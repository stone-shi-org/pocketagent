import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  filterTopOutlineLevels,
  getOutlineLevels,
  resolveActiveFilteredHeadingId,
  type OutlineHeading,
} from '../notes/outline.js';
import type { ToolbarHeadingDepth } from '../notes/outline-panel-pref.js';
import { Icon } from './Icon.js';

export type { ToolbarHeadingDepth };

export interface NoteContentToolbarProps {
  /** All extracted headings for the current note (filtered to top 1, 2, or 3 levels in the dropdown). */
  headings: readonly OutlineHeading[];
  /** Currently active heading ID in the note (may point to a deeper heading such as H3/H4). */
  activeHeadingId: string | null;
  /** Jumps to the chosen heading in Read, Live, Source, or plain-textarea edit modes. */
  onSelectHeading: (heading: OutlineHeading) => void;
  /** Controlled heading depth (`1` = L1 only, `2` = L1+L2 default, `3` = L1+L2+L3). Defaults to `2` when omitted. */
  headingDepth?: ToolbarHeadingDepth;
  /** Called when the user switches between `L1`, `L2`, and `L3`. */
  onChangeHeadingDepth?: (depth: ToolbarHeadingDepth) => void;
  /** Current in-note search query. */
  findQuery: string;
  /** Total matched results in the active note for `findQuery`. */
  findMatchCount: number;
  /** 0-based index of the active match, or `-1` when none. */
  findActiveIndex: number;
  /** Called when the search input text changes. */
  onFindQueryChange: (query: string) => void;
  /** Steps to the next matched result (wraps around). */
  onFindNext: () => void;
  /** Steps to the previous matched result (wraps around). */
  onFindPrev: () => void;
  /** Clears the search query and removes highlights. */
  onFindClear: () => void;
  /** Optional ref to the search input so Ctrl/Cmd+F can focus it. */
  findInputRef?: RefObject<HTMLInputElement> | MutableRefObject<HTMLInputElement | null>;
  /** PA-297: Optional Sticker tray toggle for inline `![[x.svg|48]]` inserts in text notes. */
  stickerTrayOpen?: boolean;
  onToggleStickerTray?: () => void;
}

/**
 * Toolbar rendered directly underneath the note tab bar in `NotesVaultPage`.
 * Provides a top-two-level heading jump dropdown and an in-note search bar
 * that highlights matches and steps between results.
 */
export function NoteContentToolbar({
  headings,
  activeHeadingId,
  onSelectHeading,
  headingDepth,
  onChangeHeadingDepth,
  findQuery,
  findMatchCount,
  findActiveIndex,
  onFindQueryChange,
  onFindNext,
  onFindPrev,
  onFindClear,
  findInputRef,
  stickerTrayOpen = false,
  onToggleStickerTray,
}: NoteContentToolbarProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const [internalDepth, setInternalDepth] = useState<ToolbarHeadingDepth>(2);
  const [highlightedIdx, setHighlightedIdx] = useState<number>(-1);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const depth: ToolbarHeadingDepth = headingDepth ?? internalDepth;
  const handleSelectDepth = useCallback(
    (next: ToolbarHeadingDepth) => {
      if (headingDepth === undefined) {
        setInternalDepth(next);
      }
      onChangeHeadingDepth?.(next);
    },
    [headingDepth, onChangeHeadingDepth],
  );

  const includedLevels = useMemo(
    () => getOutlineLevels(headings).slice(0, depth),
    [headings, depth],
  );
  const topHeadings = useMemo(
    () => filterTopOutlineLevels(headings, depth),
    [headings, depth],
  );
  const activeFilteredId = useMemo(
    () => resolveActiveFilteredHeadingId(headings, topHeadings, activeHeadingId),
    [headings, topHeadings, activeHeadingId],
  );
  const activeHeading = useMemo(
    () => (activeFilteredId ? topHeadings.find((h) => h.id === activeFilteredId) ?? null : null),
    [topHeadings, activeFilteredId],
  );

  // Close the dropdown automatically if headings disappear (e.g. note switched to headingless note).
  useEffect(() => {
    if (menuOpen && topHeadings.length === 0) {
      setMenuOpen(false);
    }
  }, [menuOpen, topHeadings.length]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const handleToggleMenu = useCallback(() => {
    if (topHeadings.length === 0) return;
    setMenuOpen((prev) => {
      const next = !prev;
      if (next) {
        const activeIdx = activeFilteredId
          ? topHeadings.findIndex((h) => h.id === activeFilteredId)
          : 0;
        setHighlightedIdx(activeIdx >= 0 ? activeIdx : 0);
      }
      return next;
    });
  }, [topHeadings, activeFilteredId]);

  const handleChooseHeading = useCallback(
    (heading: OutlineHeading) => {
      setMenuOpen(false);
      onSelectHeading(heading);
    },
    [onSelectHeading],
  );

  const handleTriggerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>) => {
      if (topHeadings.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!menuOpen) {
          const activeIdx = activeFilteredId
            ? topHeadings.findIndex((h) => h.id === activeFilteredId)
            : 0;
          setHighlightedIdx(activeIdx >= 0 ? activeIdx : 0);
          setMenuOpen(true);
        } else {
          setHighlightedIdx((idx) => (idx + 1) % topHeadings.length);
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!menuOpen) {
          setHighlightedIdx(topHeadings.length - 1);
          setMenuOpen(true);
        } else {
          setHighlightedIdx((idx) => (idx - 1 + topHeadings.length) % topHeadings.length);
        }
      } else if (e.key === 'Enter' && menuOpen && highlightedIdx >= 0 && topHeadings[highlightedIdx]) {
        e.preventDefault();
        handleChooseHeading(topHeadings[highlightedIdx]!);
      }
    },
    [topHeadings, menuOpen, activeFilteredId, highlightedIdx, handleChooseHeading],
  );

  const handleFindKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (findMatchCount > 0) {
          if (e.shiftKey) onFindPrev();
          else onFindNext();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (findQuery.length > 0) {
          onFindClear();
        } else {
          e.currentTarget.blur();
        }
      }
    },
    [findMatchCount, findQuery, onFindNext, onFindPrev, onFindClear],
  );

  const hasActiveQuery = findQuery.trim().length > 0;
  const triggerLabel =
    topHeadings.length === 0
      ? 'No headings'
      : activeHeading
        ? activeHeading.text
        : 'Headings';

  return (
    <div
      className="notes-content-toolbar"
      role="toolbar"
      aria-label="Note tools"
      data-testid="notes-content-toolbar"
    >
      <div className="notes-content-toolbar-heading-group">
        <div ref={anchorRef} className="notes-content-toolbar-heading-anchor">
          <button
            ref={triggerRef}
            type="button"
            className={`notes-content-toolbar-heading-trigger${menuOpen ? ' open' : ''}`}
            data-testid="notes-toolbar-heading-trigger"
            disabled={topHeadings.length === 0}
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            aria-label="Jump to heading"
            title={
              topHeadings.length === 0
                ? 'No headings in this note'
                : activeHeading
                  ? `Heading: ${activeHeading.text}`
                  : 'Jump to heading'
            }
            onClick={handleToggleMenu}
            onKeyDown={handleTriggerKeyDown}
          >
            <Icon name="outline" size={13} className="notes-content-toolbar-heading-icon" />
            <span className="notes-content-toolbar-heading-label">{triggerLabel}</span>
            <Icon
              name="chevron-down"
              size={12}
              className={`notes-content-toolbar-heading-caret${menuOpen ? ' open' : ''}`}
            />
          </button>

          {menuOpen && topHeadings.length > 0 && (
            <div
              className="notes-content-toolbar-heading-menu"
              role="listbox"
              aria-label="Note headings"
              data-testid="notes-toolbar-heading-menu"
            >
              {topHeadings.map((heading, idx) => {
                const depthRank = Math.max(0, includedLevels.indexOf(heading.level));
                const depthClass =
                  depthRank === 0 ? 'is-top' : depthRank === 1 ? 'is-sub' : 'is-sub-2';
                const isSelected = heading.id === activeFilteredId;
                const isHighlighted = idx === highlightedIdx;
                return (
                  <button
                    key={heading.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-heading-level={heading.level}
                    data-heading-rank={depthRank + 1}
                    className={[
                      'notes-content-toolbar-heading-option',
                      depthClass,
                      isSelected ? 'active' : '',
                      isHighlighted ? 'highlighted' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseEnter={() => setHighlightedIdx(idx)}
                    onClick={() => handleChooseHeading(heading)}
                    title={heading.text}
                  >
                    <span className="notes-content-toolbar-heading-level">H{heading.level}</span>
                    <span className="notes-content-toolbar-heading-text">{heading.text}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          className="notes-content-toolbar-depth-switch"
          role="group"
          aria-label="Heading depth"
          data-testid="notes-toolbar-depth-switch"
        >
          <button
            type="button"
            className={`notes-content-toolbar-depth-btn${depth === 1 ? ' active' : ''}`}
            data-testid="notes-toolbar-depth-l1"
            aria-pressed={depth === 1}
            disabled={headings.length === 0}
            title="Show top heading level only (L1)"
            onClick={() => handleSelectDepth(1)}
          >
            L1
          </button>
          <button
            type="button"
            className={`notes-content-toolbar-depth-btn${depth === 2 ? ' active' : ''}`}
            data-testid="notes-toolbar-depth-l2"
            aria-pressed={depth === 2}
            disabled={headings.length === 0}
            title="Show top 2 heading levels (L1 + L2)"
            onClick={() => handleSelectDepth(2)}
          >
            L2
          </button>
          <button
            type="button"
            className={`notes-content-toolbar-depth-btn${depth === 3 ? ' active' : ''}`}
            data-testid="notes-toolbar-depth-l3"
            aria-pressed={depth === 3}
            disabled={headings.length === 0}
            title="Show top 3 heading levels (L1 + L2 + L3)"
            onClick={() => handleSelectDepth(3)}
          >
            L3
          </button>
        </div>
      </div>

      <div className="notes-content-toolbar-find">
        <div className="notes-content-toolbar-find-field">
          <Icon name="search" size={13} className="notes-content-toolbar-find-icon" />
          <input
            ref={findInputRef}
            type="text"
            className="notes-content-toolbar-find-input"
            value={findQuery}
            onChange={(e) => onFindQueryChange(e.target.value)}
            onKeyDown={handleFindKeyDown}
            placeholder="Find in note…"
            aria-label="Find in note"
            data-testid="notes-toolbar-find-input"
          />
          {hasActiveQuery && (
            <span
              className={`notes-content-toolbar-find-count${findMatchCount === 0 ? ' is-empty' : ''}`}
              data-testid="notes-toolbar-find-count"
              aria-live="polite"
            >
              {findMatchCount > 0 ? `${findActiveIndex + 1} / ${findMatchCount}` : '0 / 0'}
            </span>
          )}
          {findQuery.length > 0 && (
            <button
              type="button"
              className="notes-content-toolbar-find-clear"
              onClick={onFindClear}
              aria-label="Clear search"
              title="Clear search (Esc)"
              data-testid="notes-toolbar-find-clear"
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
        <div className="notes-content-toolbar-find-steps" role="group" aria-label="Match navigation">
          <button
            type="button"
            className="notes-nav-btn notes-content-toolbar-step-btn"
            disabled={findMatchCount === 0}
            onClick={onFindPrev}
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            data-testid="notes-toolbar-find-prev"
          >
            <Icon name="chevron-up" size={13} />
          </button>
          <button
            type="button"
            className="notes-nav-btn notes-content-toolbar-step-btn"
            disabled={findMatchCount === 0}
            onClick={onFindNext}
            aria-label="Next match"
            title="Next match (Enter)"
            data-testid="notes-toolbar-find-next"
          >
            <Icon name="chevron-down" size={13} />
          </button>
        </div>
        {onToggleStickerTray && (
          <button
            type="button"
            className={`notes-btn small${stickerTrayOpen ? ' active' : ''}`}
            aria-pressed={stickerTrayOpen}
            title="Insert sticker inline"
            data-testid="notes-toolbar-stickers-btn"
            onClick={onToggleStickerTray}
          >
            <Icon name="sparkles" size={13} />
            <span>Stickers</span>
          </button>
        )}
      </div>
    </div>
  );
}
