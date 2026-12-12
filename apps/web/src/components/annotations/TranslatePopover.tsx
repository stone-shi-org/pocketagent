import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_TRANSLATE_CONTEXT_CHARS,
  MAX_TRANSLATE_TEXT_CHARS,
  MAX_TRANSLATE_TITLE_CHARS,
  parseTranslateStreamOutput,
  TRANSLATE_TARGET_LANGUAGES,
  type NoteTranslateContext,
} from '@pocketagent/protocol';
import { copyText } from '../../agent/clipboard.js';
import { useHostApi } from '../../hosts/HostContext.js';
import { readSavedTargetLanguage, writeSavedTargetLanguage } from '../../notes/note-translate.js';
import { Icon } from '../Icon.js';
import {
  computeAnchoredCardPosition,
  type AnchoredRect,
  type NoteSelectionAnchor,
} from './helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-286 (Epic PA-280, Notes Annotations 6/6; ported from IQB `TranslatePopover.tsx`):
 * Context-aware Fast AI selection translation popover (anchored card on desktop;
 * bottom sheet above `--vv-kb-inset` on phones / coarse-pointer devices).
 */

export interface TranslateRequestPayload {
  text: string;
  anchorRect?: AnchoredRect | null;
  anchor?: NoteSelectionAnchor | null;
  context?: NoteTranslateContext | null;
}

export interface TranslatePopoverProps {
  vaultId: string;
  request: TranslateRequestPayload;
  readOnly?: boolean;
  onSaveAnnotation?: (
    kind: 'remark' | 'callout',
    anchor: NoteSelectionAnchor,
    body: string,
    anchorRect?: AnchoredRect | null,
  ) => void;
  onClose: () => void;
}

function buildSanitizedContextPayload(
  ctx: NoteTranslateContext | null | undefined,
): NoteTranslateContext | null {
  if (!ctx) return null;
  const articleTitle = ctx.articleTitle?.trim().slice(0, MAX_TRANSLATE_TITLE_CHARS) || null;
  const sectionHeading = ctx.sectionHeading?.trim().slice(0, MAX_TRANSLATE_TITLE_CHARS) || null;
  const surroundingText = ctx.surroundingText?.trim().slice(0, MAX_TRANSLATE_CONTEXT_CHARS) || null;
  if (!articleTitle && !sectionHeading && !surroundingText) return null;
  return { articleTitle, sectionHeading, surroundingText };
}

export function TranslatePopover({
  vaultId,
  request,
  readOnly = false,
  onSaveAnnotation,
  onClose,
}: TranslatePopoverProps): JSX.Element {
  const api = useHostApi();
  useVisualViewportInset(true);

  const [targetLang, setTargetLang] = useState<string>(() => readSavedTargetLanguage());
  const [rawOutput, setRawOutput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelMeta, setModelMeta] = useState<{ model?: string; slot?: 'fast' | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  const cardRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [vpSize, setVpSize] = useState<{ w: number; h: number }>(() =>
    typeof window !== 'undefined'
      ? { w: window.innerWidth, h: window.innerHeight }
      : { w: 1200, h: 800 },
  );

  useEffect(() => {
    const update = (): void => setVpSize({ w: window.innerWidth, h: window.innerHeight });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        abortRef.current?.abort();
        onClose();
      }
    };
    const onMouseDown = (e: MouseEvent): void => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        abortRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [onClose]);

  const runTranslate = useCallback(
    async (langCode: string) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setIsLoading(true);
      setError(null);
      setRawOutput('');
      setModelMeta(null);

      try {
        const clippedText = request.text.trim().slice(0, MAX_TRANSLATE_TEXT_CHARS);
        if (!clippedText) {
          throw new Error('Selected text is empty.');
        }

        let accumulated = '';
        let streamErr: string | null = null;

        await api.translateNoteSelection(
          vaultId,
          {
            text: clippedText,
            targetLanguage: langCode,
            context: buildSanitizedContextPayload(request.context),
          },
          (evt) => {
            if (ctrl.signal.aborted) return;
            if ('error' in evt && evt.error) {
              streamErr = evt.error;
            } else if ('delta' in evt && typeof evt.delta === 'string' && evt.delta) {
              accumulated += evt.delta;
              setRawOutput(accumulated);
            } else if ('done' in evt && evt.done) {
              setModelMeta({ model: evt.model, slot: evt.slot });
            }
          },
          ctrl.signal,
        );

        if (ctrl.signal.aborted) return;
        if (streamErr) {
          throw new Error(streamErr);
        }
        if (!accumulated.trim()) {
          throw new Error('Translation returned empty output.');
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Translation failed.');
      } finally {
        if (!ctrl.signal.aborted) {
          setIsLoading(false);
        }
      }
    },
    [api, vaultId, request.text, request.context],
  );

  useEffect(() => {
    void runTranslate(targetLang);
    return () => {
      abortRef.current?.abort();
    };
  }, [runTranslate, targetLang, retrySeq]);

  const parsed = useMemo(() => parseTranslateStreamOutput(rawOutput), [rawOutput]);

  const cardPos = useMemo(() => {
    const cardW = Math.min(390, Math.max(280, vpSize.w - 24));
    return computeAnchoredCardPosition(request.anchorRect, cardW, 300, vpSize.w, vpSize.h);
  }, [request.anchorRect, vpSize.w, vpSize.h]);

  const handleLanguageChange = (nextCode: string): void => {
    setTargetLang(nextCode);
    writeSavedTargetLanguage(nextCode);
  };

  const handleClose = (): void => {
    abortRef.current?.abort();
    onClose();
  };

  const handleCopy = async (): Promise<void> => {
    const textToCopy = parsed.translation.trim();
    if (!textToCopy) return;
    const ok = await copyText(textToCopy);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  const handleSaveAsRemark = (): void => {
    const body = parsed.translation.trim();
    if (readOnly || !onSaveAnnotation || !request.anchor || !body) return;
    const anchor = request.anchor;
    const anchorRect = request.anchorRect;
    handleClose();
    onSaveAnnotation('remark', anchor, body, anchorRect);
  };

  return (
    <div
      className="pa-translate-backdrop"
      data-annotation-ui="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        ref={cardRef}
        className="pa-translate-popover"
        role="dialog"
        aria-label="Translate selection"
        data-annotation-ui="true"
        data-testid="pa-translate-popover"
        style={{ top: cardPos.top, left: cardPos.left }}
      >
        <div className="pa-ann-sheet-handle" aria-hidden="true" />
        <div className="pa-translate-head">
          <div className="pa-translate-title">
            <Icon name="languages" size={15} className="pa-translate-icon" />
            <span>Translate</span>
            <span className="pa-translate-fast-badge" title="Uses the configured Fast AI model">
              Fast AI
            </span>
          </div>
          <button
            type="button"
            className="pa-ann-icon-btn"
            onClick={handleClose}
            aria-label="Close translation"
            title="Close (Esc)"
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="pa-translate-controls">
          <div className="pa-translate-from" title="Source language auto-detected by AI">
            <span className="pa-translate-label">From</span>
            <span className="pa-translate-detected">
              {parsed.detectedLanguage ? `${parsed.detectedLanguage} (auto)` : 'Auto-detect'}
            </span>
          </div>
          <span className="pa-translate-arrow" aria-hidden="true">
            →
          </span>
          <label className="pa-translate-to">
            <span className="pa-translate-label">To</span>
            <select
              className="pa-ann-input pa-ann-select pa-translate-select"
              aria-label="Translate to language"
              value={targetLang}
              onChange={(e) => handleLanguageChange(e.target.value)}
            >
              {TRANSLATE_TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="pa-translate-source" title={request.text}>
          {request.text}
        </div>

        <div className="pa-translate-body" aria-live="polite">
          {error ? (
            <div className="pa-translate-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setRetrySeq((s) => s + 1)}
              >
                <Icon name="rotate" size={12} />
                <span>Retry</span>
              </button>
            </div>
          ) : parsed.translation ? (
            <div className="pa-translate-result">{parsed.translation}</div>
          ) : (
            <div className="pa-translate-loading">
              <span className="pa-translate-spinner" aria-hidden="true" />
              <span>Detecting language &amp; translating…</span>
            </div>
          )}
        </div>

        <div className="pa-translate-foot">
          <span className="pa-translate-meta">
            {isLoading && parsed.translation
              ? 'Translating…'
              : modelMeta?.model
                ? `${modelMeta.slot === 'fast' ? 'Fast · ' : ''}${modelMeta.model}`
                : request.context?.sectionHeading || request.context?.articleTitle
                  ? 'Context-aware'
                  : ''}
          </span>
          <div className="pa-translate-actions">
            {!readOnly && onSaveAnnotation && request.anchor && parsed.translation.trim() && (
              <button
                type="button"
                className="notes-btn small"
                title="Save translation as a personal remark on this selection"
                onClick={handleSaveAsRemark}
              >
                <Icon name="message-square" size={12} />
                <span>Save as Remark</span>
              </button>
            )}
            <button
              type="button"
              className="notes-btn small"
              disabled={!parsed.translation.trim()}
              onClick={() => void handleCopy()}
            >
              <Icon name={copied ? 'check' : 'copy'} size={12} />
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button type="button" className="notes-btn small" onClick={handleClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
