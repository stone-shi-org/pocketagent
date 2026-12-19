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
import type { NoteDictationCleanupMode } from '@pocketagent/protocol';
import {
  filterTopOutlineLevels,
  getOutlineLevels,
  resolveActiveFilteredHeadingId,
  type OutlineHeading,
} from '../notes/outline.js';
import type { ToolbarHeadingDepth } from '../notes/outline-panel-pref.js';
import type { AudioInputDevice } from '../audio/devices.js';
import type {
  NoteDictationStatus,
  NoteDictationTransportLabel,
} from '../audio/note-dictation.js';
import { Icon } from './Icon.js';
import { MicPicker } from './MicPicker.js';

export type { ToolbarHeadingDepth };

const DICTATION_LANGUAGE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '', label: 'Auto' },
  { value: 'en', label: 'EN' },
  { value: 'zh', label: 'ZH' },
  { value: 'ja', label: 'JA' },
  { value: 'ko', label: 'KO' },
  { value: 'es', label: 'ES' },
  { value: 'fr', label: 'FR' },
  { value: 'de', label: 'DE' },
];

const DICTATION_LEVEL_BAR_WEIGHTS = [0.45, 0.75, 1.0, 0.85, 0.6, 0.4] as const;

export interface NoteToolbarDictationProps {
  /** True when an STT model is configured; hides the Dictate button when false. */
  available: boolean;
  /** True while dictation is connecting, capturing, or finalizing. */
  active: boolean;
  /** Current stream / capture activity state. */
  status: NoteDictationStatus;
  /** Live per-frame mic RMS energy (0..1). */
  level: number;
  /** Active STT model label shown in the status strip. */
  modelLabel: string;
  /** Active transport badge (`'Live Stream' | 'Realtime' | 'VAD'`). */
  transportLabel: NoteDictationTransportLabel;
  /** True when the effective STT model advertises multilingual language switching. */
  multilingual: boolean;
  /** Selected language (`''` = auto-detect, or ISO-639-1 / BCP-47 tag). */
  language: string;
  /** Called when the user switches dictation language (locked while `active`). */
  onChangeLanguage?: (language: string) => void;
  /** Toggles dictation on/off (switches Read mode -> Live edit mode when starting). */
  onToggle: () => void;
  /** Audio input devices from `useAudioInputDevices()`. */
  micDevices?: AudioInputDevice[];
  selectedMicId?: string;
  onSelectMic?: (deviceId: string) => void;
  onRefreshMics?: () => void;
  /** Non-fatal server warning (e.g. unsupported language, falling behind, capacity 503). */
  warning?: string | null;
  /** Fatal dictation error (e.g. microphone denied/disconnected). */
  error?: string | null;
  /** Dismisses the visible warning/error toast. */
  onDismissNotice?: () => void;
  /** PA-319: Active effective LLM cleanup mode (`'off' | 'on-stop' | 'live'`). */
  cleanupMode?: NoteDictationCleanupMode;
  /** PA-319: True when Vault Settings locked cleanup to `'off'` (disables quick override & manual Clean up). */
  vaultCleanupLockedOff?: boolean;
  /** PA-319: Quick per-session cleanup mode override in the dictation bar (respects vault `'off'` lockdown). */
  onChangeCleanupMode?: (mode: NoteDictationCleanupMode) => void;
  /** PA-319: True while LLM cleanup is actively running (live segment or post-stop flush). */
  cleaning?: boolean;
  /** PA-319: True when uncleaned dictated spans exist and one-off "Clean up" is permitted. */
  canManualCleanup?: boolean;
  /** PA-319: Runs explicit one-off LLM cleanup on uncleaned dictated spans. */
  onManualCleanup?: () => void;
  /** PA-319: Subtle non-blocking confirmation toast shown after cleanup applies (e.g. `"Cleaned up dictation"`). */
  cleanupUndoNotice?: string | null;
  /** PA-319: Undoes the single cleanup transaction to restore exact raw STT text. */
  onUndoCleanup?: () => void;
  /** PA-319: Dismisses the cleanup undo toast without undoing. */
  onDismissCleanupUndo?: () => void;
}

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
  /** Whether the in-note find-and-replace bar is expanded. */
  replaceOpen?: boolean;
  /** Whether replacing is allowed for the active note (hidden when false/unset). */
  canReplace?: boolean;
  /** Current replacement text. */
  replaceText?: string;
  /** Optional transient status label after replacing (e.g. "Replaced 3"). */
  replaceStatus?: string | null;
  /** Toggles the replace bar from the small button next to Find in note. */
  onToggleReplace?: () => void;
  /** Closes the replace bar (e.g. Escape or close button). */
  onCloseReplace?: () => void;
  /** Called when the replacement input text changes. */
  onReplaceTextChange?: (value: string) => void;
  /** Replaces the currently active match and advances to the next one. */
  onReplaceOne?: () => void;
  /** Replaces all matches of `findQuery` in the active note. */
  onReplaceAll?: () => void;
  /** Optional ref to the replacement input so Cmd/Ctrl+R can focus it. */
  replaceInputRef?: RefObject<HTMLInputElement> | MutableRefObject<HTMLInputElement | null>;
  /** PA-297: Optional Sticker tray toggle for inline `![[x.svg|48]]` inserts in text notes. */
  stickerTrayOpen?: boolean;
  onToggleStickerTray?: () => void;
  /** PA-318: Hands-free voice dictation button & inline status strip. */
  dictation?: NoteToolbarDictationProps;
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
  replaceOpen = false,
  canReplace = false,
  replaceText = '',
  replaceStatus = null,
  onToggleReplace,
  onCloseReplace,
  onReplaceTextChange,
  onReplaceOne,
  onReplaceAll,
  replaceInputRef,
  stickerTrayOpen = false,
  onToggleStickerTray,
  dictation,
}: NoteContentToolbarProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const [micPickerOpen, setMicPickerOpen] = useState(false);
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
        } else if (replaceOpen && onCloseReplace) {
          onCloseReplace();
        } else {
          e.currentTarget.blur();
        }
      }
    },
    [findMatchCount, findQuery, onFindNext, onFindPrev, onFindClear, replaceOpen, onCloseReplace],
  );

  const handleReplaceKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (findMatchCount > 0 && findQuery.trim().length > 0) {
          if (e.metaKey || e.ctrlKey || e.altKey) {
            onReplaceAll?.();
          } else {
            onReplaceOne?.();
          }
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (onCloseReplace) {
          onCloseReplace();
        } else {
          e.currentTarget.blur();
        }
      }
    },
    [findMatchCount, findQuery, onReplaceOne, onReplaceAll, onCloseReplace],
  );

  const hasActiveQuery = findQuery.trim().length > 0;
  const triggerLabel =
    topHeadings.length === 0
      ? 'No headings'
      : activeHeading
        ? activeHeading.text
        : 'Headings';

  const showReplaceRow = Boolean(canReplace && replaceOpen && onReplaceTextChange);
  const canExecuteReplace = Boolean(canReplace && hasActiveQuery && findMatchCount > 0);
  const showDictateButton = Boolean(dictation?.available);
  const showDictationStrip = Boolean(dictation?.available && dictation.active);
  const dictationNotice = dictation?.error || dictation?.warning || null;
  const dictationNoticeIsError = Boolean(dictation?.error);
  const cleanupUndoNotice = dictation?.cleanupUndoNotice || null;
  const isCleaningDictation = Boolean(dictation?.cleaning);
  const showStandaloneDictationNotice = Boolean(
    dictation?.available &&
      !dictation.active &&
      (dictationNotice || cleanupUndoNotice || isCleaningDictation),
  );
  const cleanupMode: NoteDictationCleanupMode | undefined = dictation?.cleanupMode;
  const vaultCleanupLockedOff = Boolean(dictation?.vaultCleanupLockedOff);
  const showManualCleanupBtn = Boolean(
    dictation?.available &&
      !dictation.active &&
      !isCleaningDictation &&
      !vaultCleanupLockedOff &&
      cleanupMode === 'off' &&
      dictation.canManualCleanup &&
      dictation.onManualCleanup,
  );
  const dictationLangOptions = useMemo(() => {
    const current = dictation?.language?.trim() ?? '';
    if (!current || DICTATION_LANGUAGE_OPTIONS.some((o) => o.value === current)) {
      return DICTATION_LANGUAGE_OPTIONS;
    }
    return [{ value: current, label: current }, ...DICTATION_LANGUAGE_OPTIONS];
  }, [dictation?.language]);
  const scaledDictationLevel = Math.max(0, Math.min(1, (dictation?.level ?? 0) * 6));

  return (
    <div
      className={`notes-content-toolbar${showReplaceRow ? ' has-replace' : ''}${showDictationStrip ? ' has-dictation' : ''}`}
      role="toolbar"
      aria-label="Note tools"
      data-testid="notes-content-toolbar"
    >
      <div className="notes-content-toolbar-main">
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
          {canReplace && onToggleReplace && (
            <button
              type="button"
              className={`notes-nav-btn notes-content-toolbar-step-btn notes-content-toolbar-replace-toggle${replaceOpen ? ' active' : ''}`}
              aria-label={replaceOpen ? 'Hide find and replace' : 'Find and replace'}
              aria-pressed={replaceOpen}
              title={replaceOpen ? 'Hide replace (Esc)' : 'Find and replace (⌘R / Ctrl+R)'}
              data-testid="notes-toolbar-replace-toggle"
              onClick={onToggleReplace}
            >
              <Icon name="arrow-left-right" size={13} />
            </button>
          )}
        </div>
      </div>
      {(onToggleStickerTray || (showDictateButton && dictation)) && (
        <div
          className="notes-content-toolbar-actions"
          data-testid="notes-toolbar-actions"
        >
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
          {showDictateButton && dictation && (
            <div className="notes-content-toolbar-dictate-group">
              <button
                type="button"
                className={`notes-btn small notes-dictate-btn${dictation.active ? ' active is-dictating' : ''}`}
                aria-pressed={dictation.active}
                title={
                  dictation.active
                    ? 'Stop hands-free dictation'
                    : `Start hands-free dictation (${dictation.modelLabel || dictation.transportLabel})`
                }
                data-testid="notes-toolbar-dictate-btn"
                onClick={dictation.onToggle}
              >
                {dictation.active ? (
                  <>
                    <span className="notes-dictation-pulse-dot" aria-hidden="true" />
                    <Icon name="stop" size={11} />
                    <span>{dictation.status === 'stopping' ? 'Stopping…' : 'Stop'}</span>
                  </>
                ) : (
                  <>
                    <Icon name="mic" size={13} />
                    <span>Dictate</span>
                  </>
                )}
              </button>
              {showManualCleanupBtn && dictation.onManualCleanup && (
                <button
                  type="button"
                  className="notes-btn small notes-dictation-cleanup-btn"
                  title="Clean up dictated text with fast AI"
                  data-testid="notes-toolbar-dictate-cleanup-btn"
                  onClick={dictation.onManualCleanup}
                >
                  <Icon name="sparkles" size={12} />
                  <span>Clean up</span>
                </button>
              )}
              {cleanupMode !== undefined && !dictation.active && (
                vaultCleanupLockedOff ? (
                  <span
                    className="notes-dictation-cleanup-locked"
                    title="Dictation LLM cleanup is locked off in Vault Settings."
                    data-testid="notes-toolbar-dictate-cleanup-mode"
                    data-vault-locked="true"
                  >
                    Cleanup: Off (Vault)
                  </span>
                ) : dictation.onChangeCleanupMode ? (
                  <select
                    className="notes-dictation-cleanup-select"
                    value={cleanupMode}
                    onChange={(e) =>
                      dictation.onChangeCleanupMode?.(e.target.value as NoteDictationCleanupMode)
                    }
                    aria-label="Dictation cleanup mode"
                    title="Dictation LLM cleanup mode"
                    data-testid="notes-toolbar-dictate-cleanup-mode"
                  >
                    <option value="off">Cleanup: Off</option>
                    <option value="on-stop">Cleanup: On stop</option>
                    <option value="live">Cleanup: Live</option>
                  </select>
                ) : null
              )}
              {dictation.multilingual && !dictation.active && dictation.onChangeLanguage && (
                <select
                  className="notes-dictation-lang-select"
                  value={dictation.language}
                  onChange={(e) => dictation.onChangeLanguage?.(e.target.value)}
                  aria-label="Dictation language"
                  title="Dictation language"
                  data-testid="notes-toolbar-dictate-lang"
                >
                  {dictationLangOptions.map((opt) => (
                    <option key={opt.value || 'auto'} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
              {dictation.onSelectMic && (
                <div className="notes-dictation-mic-anchor">
                  <button
                    type="button"
                    className={`notes-nav-btn notes-content-toolbar-step-btn notes-dictation-mic-btn${micPickerOpen ? ' active' : ''}`}
                    aria-label="Choose microphone"
                    aria-haspopup="listbox"
                    aria-expanded={micPickerOpen}
                    title="Choose microphone"
                    data-testid="notes-toolbar-dictate-mic-btn"
                    onClick={() => {
                      setMicPickerOpen((open) => {
                        const next = !open;
                        if (next) dictation.onRefreshMics?.();
                        return next;
                      });
                    }}
                  >
                    <Icon name="chevron-down" size={12} />
                  </button>
                  {micPickerOpen && (
                    <MicPicker
                      devices={dictation.micDevices ?? []}
                      selectedDeviceId={dictation.selectedMicId ?? ''}
                      onSelect={(deviceId) => dictation.onSelectMic?.(deviceId)}
                      onClose={() => setMicPickerOpen(false)}
                      align="right"
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </div>
      {showDictationStrip && dictation && (
        <div
          className="notes-content-toolbar-dictation-row"
          role="status"
          aria-live="polite"
          data-testid="notes-toolbar-dictation-strip"
        >
          <button
            type="button"
            className="notes-dictation-stop-pill"
            onClick={dictation.onToggle}
            disabled={dictation.status === 'stopping'}
            aria-label="Stop dictation"
            title="Stop dictation"
            data-testid="notes-dictation-stop-btn"
          >
            <span className="notes-dictation-pulse-dot" aria-hidden="true" />
            <Icon name="mic" size={12} />
            <span>
              {dictation.status === 'connecting'
                ? 'Connecting…'
                : dictation.status === 'stopping'
                  ? 'Finalizing…'
                  : 'Dictating'}
            </span>
          </button>

          <div
            className="notes-dictation-level-meter"
            aria-hidden="true"
            data-testid="notes-dictation-level-meter"
            data-level={scaledDictationLevel.toFixed(2)}
          >
            {DICTATION_LEVEL_BAR_WEIGHTS.map((weight, idx) => {
              const heightPct = Math.round(
                Math.max(18, Math.min(100, scaledDictationLevel * weight * 100)),
              );
              return (
                <span
                  key={idx}
                  className="notes-dictation-level-bar"
                  style={{ height: `${heightPct}%` }}
                />
              );
            })}
          </div>

          <div className="notes-dictation-meta">
            {dictation.modelLabel && (
              <span
                className="notes-dictation-model-label"
                title={dictation.modelLabel}
                data-testid="notes-dictation-model-label"
              >
                {dictation.modelLabel}
              </span>
            )}
            <span
              className="notes-dictation-transport-pill"
              data-testid="notes-dictation-transport-pill"
            >
              {dictation.transportLabel}
            </span>
          </div>

          {dictation.multilingual && (
            <select
              className="notes-dictation-lang-select is-locked"
              value={dictation.language}
              disabled
              aria-label="Dictation language (locked while dictating)"
              title="Stop dictation to switch language"
              data-testid="notes-dictation-strip-lang"
            >
              {dictationLangOptions.map((opt) => (
                <option key={opt.value || 'auto'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          {cleanupMode !== undefined &&
            (vaultCleanupLockedOff ? (
              <span
                className="notes-dictation-cleanup-locked"
                title="Dictation LLM cleanup is locked off in Vault Settings."
                data-testid="notes-dictation-strip-cleanup-mode"
                data-vault-locked="true"
              >
                Cleanup: Off (Vault)
              </span>
            ) : dictation.onChangeCleanupMode ? (
              <select
                className="notes-dictation-cleanup-select"
                value={cleanupMode}
                onChange={(e) =>
                  dictation.onChangeCleanupMode?.(e.target.value as NoteDictationCleanupMode)
                }
                aria-label="Dictation cleanup mode"
                title="Dictation LLM cleanup mode"
                data-testid="notes-dictation-strip-cleanup-mode"
              >
                <option value="off">Cleanup: Off</option>
                <option value="on-stop">Cleanup: On stop</option>
                <option value="live">Cleanup: Live</option>
              </select>
            ) : null)}

          {isCleaningDictation && (
            <span
              className="notes-dictation-cleaning-pill"
              data-testid="notes-dictation-cleaning-pill"
            >
              <Icon name="sparkles" size={11} />
              <span>Cleaning…</span>
            </span>
          )}

          {dictationNotice && (
            <div
              className={`notes-dictation-toast${dictationNoticeIsError ? ' is-error' : ' is-warning'}`}
              role="alert"
              data-testid="notes-dictation-toast"
            >
              <Icon name="alert-triangle" size={12} />
              <span className="notes-dictation-toast-text">{dictationNotice}</span>
              {dictation.onDismissNotice && (
                <button
                  type="button"
                  className="notes-dictation-toast-close"
                  onClick={dictation.onDismissNotice}
                  aria-label="Dismiss dictation notice"
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {showStandaloneDictationNotice && dictation && (
        <div
          className="notes-content-toolbar-dictation-row is-notice-only"
          data-testid="notes-dictation-notice-row"
        >
          {isCleaningDictation && (
            <span
              className="notes-dictation-cleaning-pill"
              data-testid="notes-dictation-cleaning-pill"
            >
              <Icon name="sparkles" size={11} />
              <span>Cleaning up dictation…</span>
            </span>
          )}
          {cleanupUndoNotice && (
            <div
              className="notes-dictation-toast is-cleanup"
              role="status"
              aria-live="polite"
              data-testid="notes-dictation-cleanup-toast"
            >
              <Icon name="sparkles" size={12} />
              <span className="notes-dictation-toast-text">{cleanupUndoNotice}</span>
              {dictation.onUndoCleanup && (
                <>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="notes-dictation-toast-action"
                    data-testid="notes-dictation-cleanup-undo-btn"
                    onClick={dictation.onUndoCleanup}
                  >
                    Undo
                  </button>
                </>
              )}
              {dictation.onDismissCleanupUndo && (
                <button
                  type="button"
                  className="notes-dictation-toast-close"
                  onClick={dictation.onDismissCleanupUndo}
                  aria-label="Dismiss cleanup notice"
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </div>
          )}
          {dictationNotice && (
            <div
              className={`notes-dictation-toast${dictationNoticeIsError ? ' is-error' : ' is-warning'}`}
              role="alert"
              data-testid="notes-dictation-toast"
            >
              <Icon name="alert-triangle" size={12} />
              <span className="notes-dictation-toast-text">{dictationNotice}</span>
              {dictation.onDismissNotice && (
                <button
                  type="button"
                  className="notes-dictation-toast-close"
                  onClick={dictation.onDismissNotice}
                  aria-label="Dismiss dictation notice"
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {showReplaceRow && (
        <div
          className="notes-content-toolbar-replace-row"
          data-testid="notes-toolbar-replace-row"
        >
          <div className="notes-content-toolbar-replace-group">
            <div className="notes-content-toolbar-find-field notes-content-toolbar-replace-field">
              <Icon name="arrow-left-right" size={13} className="notes-content-toolbar-find-icon" />
              <input
                ref={replaceInputRef}
                type="text"
                className="notes-content-toolbar-find-input"
                value={replaceText}
                onChange={(e) => onReplaceTextChange?.(e.target.value)}
                onKeyDown={handleReplaceKeyDown}
                placeholder="Replace with…"
                aria-label="Replace with"
                data-testid="notes-toolbar-replace-input"
              />
              {replaceText.length > 0 && (
                <button
                  type="button"
                  className="notes-content-toolbar-find-clear"
                  onClick={() => onReplaceTextChange?.('')}
                  aria-label="Clear replacement"
                  title="Clear replacement"
                  data-testid="notes-toolbar-replace-clear"
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
            {replaceStatus && (
              <span
                className="notes-content-toolbar-replace-status"
                aria-live="polite"
                data-testid="notes-toolbar-replace-status"
              >
                {replaceStatus}
              </span>
            )}
            <div className="notes-content-toolbar-replace-actions" role="group" aria-label="Replace actions">
              <button
                type="button"
                className="notes-btn small notes-content-toolbar-replace-btn"
                disabled={!canExecuteReplace}
                onClick={() => onReplaceOne?.()}
                title="Replace current match (Enter)"
                data-testid="notes-toolbar-replace-one"
              >
                Replace
              </button>
              <button
                type="button"
                className="notes-btn small notes-content-toolbar-replace-btn"
                disabled={!canExecuteReplace}
                onClick={() => onReplaceAll?.()}
                title="Replace all matches (⌘↵ / Ctrl+Enter)"
                data-testid="notes-toolbar-replace-all"
              >
                All
              </button>
              {onCloseReplace && (
                <button
                  type="button"
                  className="notes-nav-btn notes-content-toolbar-step-btn"
                  onClick={onCloseReplace}
                  aria-label="Close replace"
                  title="Close replace (Esc)"
                  data-testid="notes-toolbar-replace-close"
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
