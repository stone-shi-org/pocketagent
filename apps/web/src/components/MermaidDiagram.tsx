import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import DOMPurify from 'dompurify';
import { copyText } from '../agent/clipboard.js';
import { renderMermaid } from '../notes/mermaid-render.js';
import { Icon } from './Icon.js';

/** How long an error must persist before the parser message is shown (avoids flicker while typing). */
export const MERMAID_ERROR_DELAY_MS = 1000;
const MIN_SCALE = 0.2;
const MAX_SCALE = 6;

/** Sanitizes a Mermaid SVG (svg profile + any HTML inside `<foreignObject>` labels). */
export function sanitizeMermaidSvg(svg: string): string {
  if (typeof DOMPurify?.sanitize !== 'function') return '';
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject', 'style'],
    ADD_ATTR: ['dominant-baseline', 'text-anchor', 'marker-end', 'marker-start'],
    FORBID_TAGS: ['script'],
  });
}

export interface MermaidDiagramState {
  /** Last successfully rendered (sanitized) SVG; kept while the source is invalid. */
  svg: string;
  error: { error: string; line?: number } | null;
}

/** Pure state transition for a finished render (flicker-free: a failure keeps the last SVG). */
export function applyMermaidRenderResult(
  prev: MermaidDiagramState,
  result: { svg: string } | { error: string; line?: number },
  sanitize: (svg: string) => string = sanitizeMermaidSvg,
): MermaidDiagramState {
  if ('svg' in result) return { svg: sanitize(result.svg), error: null };
  return {
    svg: prev.svg,
    error: { error: result.error, ...(result.line ? { line: result.line } : {}) },
  };
}

export interface MermaidDiagramProps {
  code: string;
  /** Optional callback for Live Preview widgets to jump into raw Mermaid editing. */
  onEdit?: () => void;
  className?: string;
}

interface View {
  scale: number;
  x: number;
  y: number;
}

const FIT: View = { scale: 1, x: 0, y: 0 };

/**
 * PA-201 (ported from IQB IN-83): Interactive Mermaid diagram card with pan/zoom,
 * fullscreen overlay, Copy SVG / Copy Mermaid, and debounced error surfacing.
 */
export function MermaidDiagram({ code, onEdit, className }: MermaidDiagramProps): JSX.Element {
  const [state, setState] = useState<MermaidDiagramState>({ svg: '', error: null });
  const { svg, error } = state;
  const [showError, setShowError] = useState(false);
  const [pending, setPending] = useState(true);
  const [view, setView] = useState<View>(FIT);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState<'svg' | 'mermaid' | null>(null);
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPending(true);
    void renderMermaid(code).then((result) => {
      if (cancelled) return;
      setPending(false);
      setState((prev) => applyMermaidRenderResult(prev, result));
      if ('svg' in result) setShowError(false);
    });
    return () => {
      cancelled = true;
    };
  }, [code]);

  // Only surface the parser error once it has persisted (the source may be mid-edit).
  const hasError = Boolean(error);
  useEffect(() => {
    if (!hasError) {
      setShowError(false);
      return;
    }
    const t = setTimeout(() => setShowError(true), MERMAID_ERROR_DELAY_MS);
    return () => clearTimeout(t);
  }, [hasError, code]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const zoom = useCallback((factor: number) => {
    setView((v) => ({
      ...v,
      scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor)),
    }));
  }, []);

  const flashCopied = (which: 'svg' | 'mermaid'): void => {
    setCopied(which);
    setTimeout(() => setCopied((c) => (c === which ? null : c)), 1500);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    dragRef.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    dragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };
  const onWheel = (e: ReactWheelEvent<HTMLDivElement>): void => {
    if (!e.ctrlKey && !e.metaKey && !fullscreen) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  };

  const stale = Boolean(error) && Boolean(svg);
  const errorText = error ? `${error.line ? `Line ${error.line}: ` : ''}${error.error}` : '';

  const toolbar = (
    <div className="dg-mermaid-toolbar" role="toolbar" aria-label="Diagram controls">
      <button
        type="button"
        className="dg-icon-btn"
        title="Zoom in"
        aria-label="Zoom in"
        onClick={() => zoom(1.25)}
      >
        <Icon name="plus" size={13} />
      </button>
      <button
        type="button"
        className="dg-icon-btn"
        title="Zoom out"
        aria-label="Zoom out"
        onClick={() => zoom(0.8)}
      >
        <Icon name="minus" size={13} />
      </button>
      <button
        type="button"
        className="dg-icon-btn"
        title="Fit"
        aria-label="Fit"
        onClick={() => setView(FIT)}
      >
        <Icon name="maximize" size={13} />
      </button>
      <button
        type="button"
        className="dg-icon-btn"
        title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        onClick={() => {
          setFullscreen((f) => !f);
          setView(FIT);
        }}
      >
        <Icon name={fullscreen ? 'close' : 'expand'} size={13} />
      </button>
      <span className="dg-toolbar-sep" />
      <button
        type="button"
        className="dg-text-btn"
        disabled={!svg}
        onClick={() => void copyText(svg).then((ok) => ok && flashCopied('svg'))}
      >
        <Icon name={copied === 'svg' ? 'check' : 'copy'} size={12} />
        <span>{copied === 'svg' ? 'Copied!' : 'Copy SVG'}</span>
      </button>
      <button
        type="button"
        className="dg-text-btn"
        onClick={() => void copyText(code).then((ok) => ok && flashCopied('mermaid'))}
      >
        <Icon name={copied === 'mermaid' ? 'check' : 'copy'} size={12} />
        <span>{copied === 'mermaid' ? 'Copied!' : 'Copy Mermaid'}</span>
      </button>
      {onEdit && !fullscreen && (
        <button
          type="button"
          className="dg-text-btn"
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onEdit();
          }}
        >
          <Icon name="edit" size={12} />
          <span>Edit</span>
        </button>
      )}
    </div>
  );

  const canvas = (
    <div
      className={`dg-mermaid-viewport${fullscreen ? ' fullscreen' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
      onDoubleClick={() => setView(FIT)}
    >
      {svg ? (
        <div
          className={`dg-mermaid-svg${stale ? ' stale' : ''}`}
          data-testid="mermaid-svg"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="dg-mermaid-source" data-testid="mermaid-source">
          <code>{code}</code>
        </pre>
      )}
      {pending && !svg && !error && <div className="dg-mermaid-pending">Rendering diagram…</div>}
    </div>
  );

  const errorBox =
    error && showError ? (
      <div className="dg-mermaid-error" role="alert" data-testid="mermaid-error">
        <span className="dg-mermaid-error-text">{errorText}</span>
      </div>
    ) : null;

  return (
    <div className={`dg-mermaid${className ? ` ${className}` : ''}`} data-testid="mermaid-diagram">
      {!fullscreen && toolbar}
      {!fullscreen && canvas}
      {!fullscreen && errorBox}
      {fullscreen && (
        <div className="dg-mermaid-overlay" role="dialog" aria-label="Diagram fullscreen">
          <div className="dg-mermaid-overlay-inner">
            {toolbar}
            {canvas}
            {errorBox}
          </div>
        </div>
      )}
    </div>
  );
}
