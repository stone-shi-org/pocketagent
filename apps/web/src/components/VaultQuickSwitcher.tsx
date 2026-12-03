import { useEffect, useMemo, useRef, useState } from 'react';
import type { ObsidianVaultConfig, VaultIconsResponse, VaultIndexNoteItem } from '@pocketagent/protocol';
import { rankQuickSwitcherNotes } from '../notes/fuzzy-match.js';
import { parentDirOf, resolveNewNotePath } from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';
import { VaultIcon } from './VaultIcon.js';

interface Props {
  vaultName: string;
  notes: readonly VaultIndexNoteItem[];
  loading: boolean;
  recentPaths: readonly string[];
  obsidianConfig: ObsidianVaultConfig;
  currentNotePath: string | null;
  iconsData?: VaultIconsResponse | null;
  onSelectNote: (path: string) => void;
  onCreateNote: (relPath: string) => void;
  onClose: () => void;
}

function renderFuzzyHighlight(text: string, indices: readonly number[]): JSX.Element {
  if (indices.length === 0) return <>{text}</>;
  const idxSet = new Set(indices);
  const parts: JSX.Element[] = [];
  let i = 0;
  while (i < text.length) {
    const matched = idxSet.has(i);
    let j = i + 1;
    while (j < text.length && idxSet.has(j) === matched) j++;
    const slice = text.slice(i, j);
    parts.push(
      matched ? (
        <mark key={i} className="notes-switcher-mark">
          {slice}
        </mark>
      ) : (
        <span key={i}>{slice}</span>
      ),
    );
    i = j;
  }
  return <>{parts}</>;
}

/**
 * PA-193 (Notes 6): Per-vault Quick Switcher (`Ctrl/Cmd+O`) — fuzzy search
 * over titles, frontmatter aliases, and vault-relative paths across the
 * current vault.
 */
export function VaultQuickSwitcher({
  vaultName,
  notes,
  loading,
  recentPaths,
  obsidianConfig,
  currentNotePath,
  iconsData = null,
  onSelectNote,
  onCreateNote,
  onClose,
}: Props): JSX.Element {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const matches = useMemo(
    () => rankQuickSwitcherNotes(notes, query, recentPaths, 60),
    [notes, query, recentPaths],
  );

  const trimmedQuery = query.trim();
  const hasExactMatch = useMemo(() => {
    if (!trimmedQuery) return true;
    const lower = trimmedQuery.toLowerCase();
    return notes.some(
      (n) =>
        n.title.toLowerCase() === lower ||
        n.path.toLowerCase() === lower ||
        n.path.toLowerCase() === `${lower}.md`,
    );
  }, [notes, trimmedQuery]);

  const showCreateOption = trimmedQuery.length > 0 && !hasExactMatch;
  const totalItems = matches.length + (showCreateOption ? 1 : 0);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>('[data-selected="true"]');
    active?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  const activateIndex = (idx: number): void => {
    if (idx < matches.length) {
      const hit = matches[idx];
      if (hit) {
        onSelectNote(hit.note.path);
        onClose();
      }
      return;
    }
    if (showCreateOption && idx === matches.length) {
      const targetPath = resolveNewNotePath(trimmedQuery, obsidianConfig, currentNotePath);
      onCreateNote(targetPath);
      onClose();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key.toLowerCase() === 'n')) {
      e.preventDefault();
      if (totalItems > 0) setSelectedIdx((prev) => (prev + 1) % totalItems);
      return;
    }
    if (e.key === 'ArrowUp' || (e.ctrlKey && e.key.toLowerCase() === 'p')) {
      e.preventDefault();
      if (totalItems > 0) setSelectedIdx((prev) => (prev - 1 + totalItems) % totalItems);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (totalItems > 0) activateIndex(Math.min(selectedIdx, totalItems - 1));
    }
  };

  return (
    <div
      className="dialog-backdrop notes-switcher-backdrop"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="dialog notes-switcher-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Quick switcher — ${vaultName}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="notes-switcher-input-row">
          <Icon name="search" size={16} className="notes-switcher-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="notes-switcher-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Jump to note in ${vaultName} (title, alias, or path)…`}
            aria-label="Quick switcher query"
          />
          <kbd className="notes-switcher-kbd">Esc</kbd>
        </div>

        <div ref={listRef} className="notes-switcher-list" role="listbox" aria-label="Matching notes">
          {loading && notes.length === 0 ? (
            <div className="notes-switcher-empty">Indexing vault notes…</div>
          ) : totalItems === 0 ? (
            <div className="notes-switcher-empty">No matching notes in this vault.</div>
          ) : (
            <>
              {matches.map((hit, idx) => {
                const isSelected = idx === selectedIdx;
                const folder = parentDirOf(hit.note.path);
                return (
                  <button
                    key={hit.note.path}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-selected={isSelected ? 'true' : undefined}
                    className={`notes-switcher-item${isSelected ? ' selected' : ''}`}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => activateIndex(idx)}
                  >
                    <VaultIcon
                      icon={iconsData?.icons[hit.note.path]}
                      svgs={iconsData?.svgs}
                      fallback={hit.note.isMarkdown ? 'file' : 'attach'}
                      size={15}
                      className="notes-switcher-item-icon"
                    />
                    <div className="notes-switcher-item-main">
                      <div className="notes-switcher-item-title-row">
                        <span className="notes-switcher-item-title">
                          {renderFuzzyHighlight(hit.note.title, hit.titleIndices)}
                        </span>
                        {hit.matchedAlias && (
                          <span className="notes-switcher-alias-chip">
                            alias: {renderFuzzyHighlight(hit.matchedAlias, hit.aliasIndices)}
                          </span>
                        )}
                      </div>
                      {(folder || hit.pathIndices.length > 0) && (
                        <div className="notes-switcher-item-path">
                          {hit.pathIndices.length > 0
                            ? renderFuzzyHighlight(hit.note.path, hit.pathIndices)
                            : folder}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}

              {showCreateOption && (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedIdx === matches.length}
                  data-selected={selectedIdx === matches.length ? 'true' : undefined}
                  className={`notes-switcher-item create${selectedIdx === matches.length ? ' selected' : ''}`}
                  onMouseEnter={() => setSelectedIdx(matches.length)}
                  onClick={() => activateIndex(matches.length)}
                >
                  <Icon name="plus" size={15} className="notes-switcher-item-icon" />
                  <div className="notes-switcher-item-main">
                    <div className="notes-switcher-item-title">
                      Create note “{trimmedQuery}”
                    </div>
                    <div className="notes-switcher-item-path">
                      {resolveNewNotePath(trimmedQuery, obsidianConfig, currentNotePath)}
                    </div>
                  </div>
                </button>
              )}
            </>
          )}
        </div>

        <div className="notes-switcher-footer">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>Scope: {vaultName}</span>
        </div>
      </div>
    </div>
  );
}
