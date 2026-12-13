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
import {
  DEFAULT_MERMAID_STYLE_PREF,
  isDefaultMermaidStylePref,
  loadMermaidStylePref,
  MERMAID_LAYOUT_OPTIONS,
  MERMAID_LOOK_OPTIONS,
  MERMAID_THEME_OPTIONS,
  saveMermaidStylePref,
  subscribeMermaidStylePref,
  type MermaidLayoutPref,
  type MermaidLookPref,
  type MermaidStylePref,
  type MermaidThemePref,
} from '../notes/mermaid-style-pref.js';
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
  const [stylePref, setStylePref] = useState<MermaidStylePref>(() => loadMermaidStylePref());
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const styleAnchorRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  useEffect(() => {
    return subscribeMermaidStylePref((next) => {
      setStylePref(next);
    });
  }, []);

  useEffect(() => {
    if (!styleMenuOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (styleAnchorRef.current && !styleAnchorRef.current.contains(e.target as Node)) {
        setStyleMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setStyleMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [styleMenuOpen]);

  const updateStylePref = useCallback((patch: Partial<MermaidStylePref>) => {
    const next = saveMermaidStylePref({ ...loadMermaidStylePref(), ...patch });
    setStylePref(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPending(true);
    void renderMermaid(code, stylePref).then((result) => {
      if (cancelled) return;
      setPending(false);
      setState((prev) => applyMermaidRenderResult(prev, result));
      if ('svg' in result) setShowError(false);
    });
    return () => {
      cancelled = true;
    };
  }, [code, stylePref.theme, stylePref.look, stylePref.layout]);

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
      <div ref={styleAnchorRef} className="dg-mermaid-style-anchor">
        <button
          type="button"
          className={`dg-text-btn dg-mermaid-style-trigger${styleMenuOpen || !isDefaultMermaidStylePref(stylePref) ? ' active' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={styleMenuOpen}
          data-testid="mermaid-style-trigger"
          title="Mermaid diagram look, theme, and layout (default for all diagrams)"
          onClick={() => setStyleMenuOpen((open) => !open)}
        >
          <Icon name="sparkles" size={12} />
          <span>Style</span>
          <Icon name="chevron-down" size={11} />
        </button>
        {styleMenuOpen && (
          <div
            className="dg-mermaid-style-popover"
            role="dialog"
            aria-label="Mermaid diagram style"
            data-testid="mermaid-style-popover"
          >
            <div className="dg-mermaid-style-field">
              <label className="dg-mermaid-style-label">
                <span>Look</span>
                <select
                  className="dg-mermaid-style-select"
                  value={stylePref.look}
                  data-testid="mermaid-style-look"
                  onChange={(e) => updateStylePref({ look: e.target.value as MermaidLookPref })}
                >
                  {MERMAID_LOOK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="dg-mermaid-style-field">
              <label className="dg-mermaid-style-label">
                <span>Theme</span>
                <select
                  className="dg-mermaid-style-select"
                  value={stylePref.theme}
                  data-testid="mermaid-style-theme"
                  onChange={(e) => updateStylePref({ theme: e.target.value as MermaidThemePref })}
                >
                  {MERMAID_THEME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="dg-mermaid-style-field">
              <label className="dg-mermaid-style-label">
                <span>Layout</span>
                <select
                  className="dg-mermaid-style-select"
                  value={stylePref.layout}
                  data-testid="mermaid-style-layout"
                  onChange={(e) => updateStylePref({ layout: e.target.value as MermaidLayoutPref })}
                >
                  {MERMAID_LAYOUT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="dg-mermaid-style-footer">
              <span className="dg-mermaid-style-note">Applies as default (frontmatter overrides)</span>
              {!isDefaultMermaidStylePref(stylePref) && (
                <button
                  type="button"
                  className="dg-mermaid-style-reset"
                  data-testid="mermaid-style-reset"
                  onClick={() => updateStylePref(DEFAULT_MERMAID_STYLE_PREF)}
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        )}
      </div>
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
