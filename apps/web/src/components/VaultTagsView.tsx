import { useMemo, useState } from 'react';
import type { VaultTagItem } from '@pocketagent/protocol';
import { buildTagTree, filterTagTree, type TagSortMode, type TagTreeNode } from '../notes/tag-tree.js';
import { Icon } from './Icon.js';
import {
  PortalContextMenu,
  positionFromContextMenuEvent,
  type ContextMenuPosition,
} from './PortalContextMenu.js';

interface Props {
  tags: readonly VaultTagItem[];
  loading: boolean;
  activeTag: string | null;
  onSelectTag: (tag: string) => void;
  onClearTag: () => void;
}

/**
 * PA-193 (Notes 6): Nested `#a/b` Tags view for the vault sidebar with unique
 * note counts, filter input, sort toggle, and click-to-filter integration.
 */
export function VaultTagsView({
  tags,
  loading,
  activeTag,
  onSelectTag,
  onClearTag,
}: Props): JSX.Element {
  const [filter, setFilter] = useState('');
  const [sortBy, setSortBy] = useState<TagSortMode>('count');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [tagMenu, setTagMenu] = useState<{
    node: TagTreeNode;
    isCollapsed: boolean;
    isActive: boolean;
    pos: ContextMenuPosition;
  } | null>(null);

  const tree = useMemo(() => buildTagTree(tags, sortBy), [tags, sortBy]);
  const visibleTree = useMemo(() => filterTagTree(tree, filter), [tree, filter]);

  const toggleNode = (fullTag: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(fullTag)) next.delete(fullTag);
      else next.add(fullTag);
      return next;
    });
  };

  const renderNode = (node: TagTreeNode, depth: number): JSX.Element => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = !filter.trim() && collapsed.has(node.fullTag);
    const isActive = activeTag === node.fullTag;

    return (
      <div key={node.fullTag} className="vault-tag-branch">
        <div
          className={`vault-tag-row${isActive ? ' active' : ''}`}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          onContextMenu={(e) => {
            const pos = positionFromContextMenuEvent(e, hasChildren ? 96 : 56, 188);
            setTagMenu({ node, isCollapsed, isActive, pos });
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              className="vault-tag-caret-btn"
              onClick={() => toggleNode(node.fullTag)}
              aria-label={isCollapsed ? `Expand #${node.fullTag}` : `Collapse #${node.fullTag}`}
              aria-expanded={!isCollapsed}
            >
              <Icon
                name="chevron-down"
                size={13}
                className={`project-caret${isCollapsed ? ' closed' : ''}`}
              />
            </button>
          ) : (
            <span className="vault-tag-caret-spacer" aria-hidden="true" />
          )}

          <button
            type="button"
            className="vault-tag-select-btn"
            onClick={() => (isActive ? onClearTag() : onSelectTag(node.fullTag))}
            title={`Filter notes by #${node.fullTag} (${node.count} ${node.count === 1 ? 'note' : 'notes'})`}
          >
            <span className="vault-tag-name">
              <span className="vault-tag-hash">#</span>
              {depth === 0 ? node.fullTag : node.segment}
            </span>
            <span className="project-count">{node.count}</span>
          </button>
        </div>

        {hasChildren && !isCollapsed && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="vault-tags-view">
      <div className="vault-tags-controls">
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter tags…"
          aria-label="Filter vault tags"
        />
        <button
          type="button"
          className="notes-btn small"
          onClick={() => setSortBy((prev) => (prev === 'count' ? 'name' : 'count'))}
          title={sortBy === 'count' ? 'Sorted by count; click to sort A–Z' : 'Sorted A–Z; click to sort by count'}
        >
          {sortBy === 'count' ? 'Count' : 'A–Z'}
        </button>
      </div>

      {activeTag && (
        <div className="vault-active-tag-bar">
          <span>
            Filtering by <strong>#{activeTag}</strong>
          </span>
          <button type="button" className="notes-link-btn" onClick={onClearTag}>
            Clear
          </button>
        </div>
      )}

      <div className="vault-tags-scroll" role="tree" aria-label="Vault tags">
        {loading && tags.length === 0 ? (
          <div className="project-empty">Loading tags…</div>
        ) : visibleTree.length === 0 ? (
          <div className="project-empty">
            {tags.length === 0 ? 'No tags in this vault yet.' : 'No matching tags.'}
          </div>
        ) : (
          visibleTree.map((node) => renderNode(node, 0))
        )}
      </div>

      {tagMenu && (
        <PortalContextMenu
          pos={tagMenu.pos}
          onClose={() => setTagMenu(null)}
          ariaLabel={`Actions for #${tagMenu.node.fullTag}`}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = tagMenu;
              setTagMenu(null);
              if (target.isActive) onClearTag();
              else onSelectTag(target.node.fullTag);
            }}
          >
            {tagMenu.isActive ? `Clear #${tagMenu.node.fullTag} filter` : `Filter by #${tagMenu.node.fullTag}`}
          </button>
          {tagMenu.node.children.length > 0 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const fullTag = tagMenu.node.fullTag;
                setTagMenu(null);
                toggleNode(fullTag);
              }}
            >
              {tagMenu.isCollapsed ? 'Expand subtags' : 'Collapse subtags'}
            </button>
          )}
        </PortalContextMenu>
      )}
    </div>
  );
}
