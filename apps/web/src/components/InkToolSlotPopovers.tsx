import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  HIGHLIGHTER_COLOR_PRESETS,
  PEN_COLOR_PRESETS,
  THICKNESS_RANGES,
  formatThicknessMm,
  isLightHexColor,
  mmToPageWidthPt,
  normalizeHexColor,
  type ColorSlotIndex,
  type InkCustomizableTool,
  type ThicknessSlotIndex,
} from '../notes/ink-tool-slots-pref.js';

interface PopoverCoords {
  top: number;
  left: number;
  caretLeft: number;
}

function useAnchoredPopover(
  open: boolean,
  widthPx: number,
  anchorRef: RefObject<HTMLElement | null> | undefined,
  popoverRef: RefObject<HTMLDivElement | null>,
  onClose: () => void,
): PopoverCoords | null {
  const [pos, setPos] = useState<PopoverCoords | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') {
      setPos(null);
      return;
    }
    const update = () => {
      const popW = Math.min(widthPx, window.innerWidth - 16);
      const anchor = anchorRef?.current;
      if (!anchor) {
        setPos({
          top: 52,
          left: Math.max(8, window.innerWidth - popW - 12),
          caretLeft: Math.round(popW / 2),
        });
        return;
      }
      const r = anchor.getBoundingClientRect();
      const centerX = r.left + r.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(centerX - popW / 2)));
      const top = Math.min(window.innerHeight - 120, Math.round(r.bottom + 8));
      const caretLeft = Math.max(18, Math.min(popW - 18, Math.round(centerX - left)));
      setPos({ top, left, caretLeft });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, widthPx, anchorRef]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchorRef, popoverRef, onClose]);

  return pos;
}

export interface InkThicknessPopoverProps {
  open: boolean;
  tool: InkCustomizableTool;
  slotIndex: ThicknessSlotIndex;
  thicknessMm: number;
  pageWidthPt: number;
  anchorRef?: RefObject<HTMLElement | null>;
  onChangeThickness: (nextMm: number) => void;
  onClose: () => void;
}

export function InkThicknessPopover({
  open,
  tool,
  slotIndex,
  thicknessMm,
  pageWidthPt,
  anchorRef,
  onChangeThickness,
  onClose,
}: InkThicknessPopoverProps): JSX.Element | null {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pos = useAnchoredPopover(open, 224, anchorRef, popoverRef, onClose);

  if (!open) return null;

  const range = THICKNESS_RANGES[tool];
  const ratio = Math.max(
    0,
    Math.min(1, (thicknessMm - range.minMm) / Math.max(0.01, range.maxMm - range.minMm)),
  );
  const widthPt = mmToPageWidthPt(thicknessMm, pageWidthPt);
  const title = tool === 'highlighter' ? 'Highlighter thickness' : 'Pen thickness';
  const dotRadius = tool === 'highlighter' ? 3 + ratio * 5 : 1.5 + ratio * 4.5;

  return (
    <div
      ref={popoverRef}
      className="ink-nb-slot-popover ink-nb-thickness-popover"
      role="dialog"
      aria-label={title}
      data-testid="ink-nb-thickness-popover"
      data-tool={tool}
      data-slot-index={slotIndex}
      style={
        pos
          ? {
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              ['--popover-caret-left' as string]: `${pos.caretLeft}px`,
            }
          : undefined
      }
    >
      <div className="ink-nb-popover-caret" aria-hidden="true" />
      <div className="ink-nb-slot-popover-title">{title}</div>
      <div className="ink-nb-thickness-row">
        <div className="ink-nb-thickness-readout" data-testid="ink-nb-thickness-readout">
          <span className="ink-nb-thickness-mm">{formatThicknessMm(thicknessMm)}</span>
          <span className="ink-nb-thickness-pt">{widthPt.toFixed(1)} pt</span>
        </div>
        <div className="ink-nb-taper-slider-wrap">
          <svg
            className="ink-nb-taper-track"
            viewBox="0 0 120 20"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <polygon points="4,10 116,4 116,16" fill="currentColor" />
          </svg>
          <span
            className="ink-nb-taper-thumb"
            style={{ left: `${Math.round(ratio * 100)}%` }}
            aria-hidden="true"
          >
            <span
              className="ink-nb-taper-thumb-dot"
              style={{ width: `${dotRadius * 2}px`, height: `${dotRadius * 2}px` }}
            />
          </span>
          <input
            type="range"
            className="ink-nb-taper-range"
            aria-label={`${title} slider`}
            data-testid="ink-nb-thickness-slider"
            min={range.minMm}
            max={range.maxMm}
            step={range.stepMm}
            value={thicknessMm}
            onChange={(e) => onChangeThickness(Number(e.target.value))}
          />
        </div>
      </div>
      <div className="ink-nb-slot-popover-hint">
        Customizes slot {slotIndex + 1} (saved)
      </div>
    </div>
  );
}

export type InkColorPopoverTab = 'presets' | 'custom' | 'history';

export interface InkColorPopoverProps {
  open: boolean;
  tool: InkCustomizableTool;
  slotIndex: ColorSlotIndex;
  color: string;
  history: readonly string[];
  initialTab?: InkColorPopoverTab;
  anchorRef?: RefObject<HTMLElement | null>;
  onSelectColor: (hex: string) => void;
  onClose: () => void;
}

export function InkColorPopover({
  open,
  tool,
  slotIndex,
  color,
  history,
  initialTab = 'presets',
  anchorRef,
  onSelectColor,
  onClose,
}: InkColorPopoverProps): JSX.Element | null {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pos = useAnchoredPopover(open, 232, anchorRef, popoverRef, onClose);
  const [tab, setTab] = useState<InkColorPopoverTab>(initialTab);
  const [hexDraft, setHexDraft] = useState<string>(color);

  useEffect(() => {
    setHexDraft(color);
  }, [color]);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  if (!open) return null;

  const title = tool === 'highlighter' ? 'Highlighter Color' : 'Pen Color';
  const presets = tool === 'highlighter' ? HIGHLIGHTER_COLOR_PRESETS : PEN_COLOR_PRESETS;
  const activeNorm = normalizeHexColor(color) ?? '#111827';
  const draftNorm = normalizeHexColor(hexDraft);

  const handleHexSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (draftNorm) {
      onSelectColor(draftNorm);
    }
  };

  return (
    <div
      ref={popoverRef}
      className="ink-nb-slot-popover ink-nb-color-popover"
      role="dialog"
      aria-label={title}
      data-testid="ink-nb-color-popover"
      data-tool={tool}
      data-slot-index={slotIndex}
      style={
        pos
          ? {
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              ['--popover-caret-left' as string]: `${pos.caretLeft}px`,
            }
          : undefined
      }
    >
      <div className="ink-nb-popover-caret" aria-hidden="true" />
      <div className="ink-nb-slot-popover-title">{title}</div>

      {tab === 'presets' && (
        <div
          className="ink-nb-color-grid"
          role="group"
          aria-label={`${title} presets`}
          data-testid="ink-nb-color-presets-grid"
        >
          {presets.map((preset) => {
            const isSelected = preset.hex.toLowerCase() === activeNorm;
            const light = isLightHexColor(preset.hex);
            return (
              <button
                key={preset.id}
                type="button"
                className={`ink-nb-color-cell${isSelected ? ' active' : ''}${light ? ' is-light' : ''}`}
                style={{ backgroundColor: preset.hex }}
                title={preset.label}
                aria-label={`${preset.label} (${preset.hex})`}
                aria-pressed={isSelected}
                data-testid={`ink-nb-color-preset-${preset.id}`}
                onClick={() => onSelectColor(preset.hex)}
              >
                {isSelected && (
                  <span
                    className="ink-nb-color-check"
                    style={{ color: light ? '#111827' : '#ffffff' }}
                    aria-hidden="true"
                  >
                    ✓
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {tab === 'custom' && (
        <form
          className="ink-nb-color-custom-panel"
          data-testid="ink-nb-color-custom-panel"
          onSubmit={handleHexSubmit}
        >
          <div className="ink-nb-color-custom-row">
            <label className="ink-nb-custom-color ink-nb-custom-color--lg" title="Pick custom color">
              <input
                type="color"
                aria-label={`Custom ${title}`}
                data-testid="ink-nb-color-custom-picker"
                value={activeNorm}
                onChange={(e) => {
                  const val = e.target.value;
                  setHexDraft(val);
                  onSelectColor(val);
                }}
              />
            </label>
            <input
              type="text"
              className="ink-nb-color-hex-input"
              aria-label="Hex color code"
              data-testid="ink-nb-color-hex-input"
              value={hexDraft}
              placeholder="#111827"
              maxLength={7}
              onChange={(e) => {
                const raw = e.target.value;
                setHexDraft(raw);
                const valid = normalizeHexColor(raw);
                if (valid && raw.trim().replace(/^#/, '').length === 6) {
                  onSelectColor(valid);
                }
              }}
            />
            <button
              type="submit"
              className="notes-btn small primary"
              disabled={!draftNorm}
              data-testid="ink-nb-color-hex-apply"
            >
              Set
            </button>
          </div>
          <div className="ink-nb-slot-popover-hint">
            Saves to color slot {slotIndex + 1}
          </div>
        </form>
      )}

      {tab === 'history' && (
        <div className="ink-nb-color-history-panel" data-testid="ink-nb-color-history-panel">
          {history.length === 0 ? (
            <div className="ink-nb-slot-popover-hint">No recent colors yet.</div>
          ) : (
            <div className="ink-nb-color-grid" role="group" aria-label="Recent colors">
              {history.map((hex) => {
                const isSelected = hex.toLowerCase() === activeNorm;
                const light = isLightHexColor(hex);
                return (
                  <button
                    key={hex}
                    type="button"
                    className={`ink-nb-color-cell${isSelected ? ' active' : ''}${light ? ' is-light' : ''}`}
                    style={{ backgroundColor: hex }}
                    title={hex}
                    aria-label={`Recent color ${hex}`}
                    aria-pressed={isSelected}
                    data-testid={`ink-nb-color-history-${hex.slice(1)}`}
                    onClick={() => onSelectColor(hex)}
                  >
                    {isSelected && (
                      <span
                        className="ink-nb-color-check"
                        style={{ color: light ? '#111827' : '#ffffff' }}
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="ink-nb-color-tabs" role="tablist" aria-label={`${title} mode`}>
        {(['presets', 'custom', 'history'] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`ink-nb-color-tab${tab === t ? ' active' : ''}`}
            data-testid={`ink-nb-color-tab-${t}`}
            onClick={() => {
              if (tab !== t) nativeBridge.haptic('selection');
              setTab(t);
            }}
          >
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
    </div>
  );
}
