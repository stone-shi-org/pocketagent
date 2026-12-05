import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clampPinnedNotesHeight,
  type PinnedChatNote,
} from '../agent/pinned-notes-pref.js';
import { CopyButton } from './CopyButton.js';
import { Icon } from './Icon.js';
import { Markdown } from './Transcript.js';

export interface PinnedNotesPaneProps {
  note: PinnedChatNote;
  /** Optional container ref used to clamp drag height so live chat stays visible below. */
  containerRef?: React.RefObject<HTMLElement | null>;
  onToggleCollapse: () => void;
  onResize: (heightPx: number) => void;
  onUnpin: () => void;
}

/**
 * Collapsible, drag-resizable reference notes pane docked above the live
 * transcript so IQB study notes or system design outlines stay visible while
 * follow-up Q&A streams underneath.
 */
export function PinnedNotesPane({
  note,
  containerRef,
  onToggleCollapse,
  onResize,
  onUnpin,
}: PinnedNotesPaneProps): JSX.Element {
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const isDragging = dragHeight !== null;
  const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const latestHeightRef = useRef<number>(note.heightPx);
  latestHeightRef.current = dragHeight ?? note.heightPx;

  const containerHeight = useCallback((): number | undefined => {
    const h = containerRef?.current?.getBoundingClientRect().height;
    return h && h > 0 ? h : undefined;
  }, [containerRef]);

  useEffect(() => {
    if (!isDragging) return;
    const onPointerMove = (e: PointerEvent): void => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const next = clampPinnedNotesHeight(drag.startHeight + (e.clientY - drag.startY), containerHeight());
      setDragHeight(next);
    };
    const onPointerUp = (): void => {
      const finalHeight = latestHeightRef.current;
      dragStateRef.current = null;
      setDragHeight(null);
      onResize(finalHeight);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [isDragging, containerHeight, onResize]);

  const effectiveHeight = dragHeight ?? clampPinnedNotesHeight(note.heightPx, containerHeight());

  return (
    <section
      className={`pinned-notes-pane${note.collapsed ? ' collapsed' : ''}${dragHeight !== null ? ' resizing' : ''}`}
      aria-label="Pinned notes"
      data-testid="pinned-notes-pane"
    >
      <div className="pinned-notes-header">
        <button
          type="button"
          className="pinned-notes-toggle"
          onClick={onToggleCollapse}
          aria-expanded={!note.collapsed}
          title={note.collapsed ? 'Expand pinned notes' : 'Collapse pinned notes'}
        >
          <Icon name="pin" size={13} className="pinned-notes-icon" />
          <Icon name={note.collapsed ? 'chevron-right' : 'chevron-down'} size={13} />
          <span className="pinned-notes-title">{note.title}</span>
        </button>
        <div className="pinned-notes-actions">
          <CopyButton text={note.markdown} label="Copy pinned notes" />
          <button
            type="button"
            className="pinned-notes-close"
            onClick={onUnpin}
            aria-label="Unpin notes"
            title="Unpin notes"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {!note.collapsed && (
        <>
          <div
            className="pinned-notes-body"
            style={{ height: `${effectiveHeight}px` }}
            data-testid="pinned-notes-body"
          >
            <Markdown text={note.markdown} streaming={false} />
          </div>
          <div
            className="pinned-notes-resizer"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize pinned notes"
            tabIndex={0}
            onPointerDown={(e) => {
              e.preventDefault();
              dragStateRef.current = { startY: e.clientY, startHeight: effectiveHeight };
              setDragHeight(effectiveHeight);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                onResize(clampPinnedNotesHeight(effectiveHeight + 24, containerHeight()));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                onResize(clampPinnedNotesHeight(effectiveHeight - 24, containerHeight()));
              }
            }}
          />
        </>
      )}
    </section>
  );
}
