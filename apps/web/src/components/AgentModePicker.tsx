import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isAutoApprovingAgentMode, type AgentModeInfo } from '@pocketagent/protocol';
import { Icon } from './Icon.js';
import { PickerSheet, type SelectorOption } from './SelectorRow.js';

/**
 * PA-314: Clarifying note rendered inside the mode picker whenever session-wide
 * skip-permissions is active so `Default: Ask before edits and commands` never
 * appears to contradict the red `Auto-approve` header disclosure pill.
 */
export const SKIP_PERMISSIONS_MODE_NOTE =
  'Session-wide auto-approve is on — tool calls are bypassed regardless of mode.';

export interface ModePopoverAnchorRect {
  left: number;
  bottom: number;
  width: number;
}

const POPOVER_MARGIN = 8;
const POPOVER_ESTIMATED_WIDTH = 300;

interface AgentModePickerProps {
  modes: readonly AgentModeInfo[];
  currentModeId: string | null;
  skipPermissionsEnabled: boolean;
  /** Desktop trigger rect to anchor the popover beneath; when null or coarsePointer, renders PickerSheet. */
  anchorRect: ModePopoverAnchorRect | null;
  coarsePointer: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onPick: (modeId: string) => void;
  onCancel: () => void;
}

/**
 * Single operating-mode picker owned by `AgentPane`'s `.agent-strip` (PA-314).
 * Renders an anchored dropdown popover on desktop (fine pointer) and falls back
 * to `PickerSheet` on touch/mobile or when no anchor element is measured.
 */
export function AgentModePicker({
  modes,
  currentModeId,
  skipPermissionsEnabled,
  anchorRect,
  coarsePointer,
  triggerRef,
  onPick,
  onCancel,
}: AgentModePickerProps): JSX.Element | null {
  if (modes.length === 0) return null;

  const note = skipPermissionsEnabled ? SKIP_PERMISSIONS_MODE_NOTE : null;

  if (coarsePointer || !anchorRect) {
    const options: SelectorOption[] = modes.map((m) => ({
      value: m.id,
      label: m.name,
      detail: isAutoApprovingAgentMode(m.id)
        ? `${m.description ? `${m.description} · ` : ''}Auto-approves without asking`
        : m.description || undefined,
    }));
    return (
      <PickerSheet
        title="Agent mode"
        note={note}
        value={currentModeId}
        options={options}
        onPick={onPick}
        onCancel={onCancel}
      />
    );
  }

  return (
    <DesktopModePopover
      modes={modes}
      currentModeId={currentModeId}
      note={note}
      anchorRect={anchorRect}
      triggerRef={triggerRef}
      onPick={onPick}
      onCancel={onCancel}
    />
  );
}

function DesktopModePopover({
  modes,
  currentModeId,
  note,
  anchorRect,
  triggerRef,
  onPick,
  onCancel,
}: {
  modes: readonly AgentModeInfo[];
  currentModeId: string | null;
  note: string | null;
  anchorRect: ModePopoverAnchorRect;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onPick: (modeId: string) => void;
  onCancel: () => void;
}): JSX.Element {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(POPOVER_ESTIMATED_WIDTH);

  useEffect(() => {
    const width = popoverRef.current?.offsetWidth;
    if (width && width > 0 && width !== measuredWidth) {
      setMeasuredWidth(width);
    }
  }, [measuredWidth]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCancel();
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (
        !popoverRef.current?.contains(target) &&
        !triggerRef?.current?.contains(target)
      ) {
        onCancel();
      }
    };
    const onResize = (): void => onCancel();
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
    };
  }, [onCancel, triggerRef]);

  const position = useMemo(() => {
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const maxLeft = Math.max(POPOVER_MARGIN, viewportW - measuredWidth - POPOVER_MARGIN);
    const left = Math.round(Math.max(POPOVER_MARGIN, Math.min(anchorRect.left, maxLeft)));
    const top = Math.round(anchorRect.bottom + 6);
    return { left, top };
  }, [anchorRect.left, anchorRect.bottom, measuredWidth]);

  const popover = (
    <div
      ref={popoverRef}
      className="model-picker mode-popover"
      role="listbox"
      aria-label="Agent mode"
      style={{ left: position.left, top: position.top }}
    >
      {note && (
        <div className="mode-picker-note" role="note">
          <Icon name="shield" size={13} />
          <span>{note}</span>
        </div>
      )}
      {modes.map((mode) => {
        const isCurrent = mode.id === currentModeId;
        const autoApproves = isAutoApprovingAgentMode(mode.id);
        return (
          <button
            key={mode.id}
            type="button"
            role="option"
            aria-selected={isCurrent}
            className={isCurrent ? 'active' : ''}
            onMouseDown={(e) => {
              // Fire before document pointerdown outside-click dismissal races it.
              e.preventDefault();
              onPick(mode.id);
            }}
          >
            <span className="model-row">
              <span className="mode-name-group">
                <span className="model-name">{mode.name}</span>
                {autoApproves && <span className="mode-auto-tag">Auto-approves</span>}
              </span>
              {isCurrent && <Icon name="check" size={14} />}
            </span>
            {mode.description && <span className="model-desc">{mode.description}</span>}
          </button>
        );
      })}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(popover, document.body);
  }
  return popover;
}
