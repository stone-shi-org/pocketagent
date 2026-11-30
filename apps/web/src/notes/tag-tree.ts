import type { VaultTagItem } from '@pocketagent/protocol';

/**
 * PA-193 (Notes 6): Builds and filters a nested `#a/b/c` tag tree from the
 * server's `VaultTagItem[]` list for the vault Tags view.
 */

export interface TagTreeNode {
  segment: string;
  fullTag: string;
  count: number;
  directCount: number;
  occurrenceCount: number;
  children: TagTreeNode[];
}

export type TagSortMode = 'count' | 'name';

export function buildTagTree(
  tags: readonly VaultTagItem[],
  sortBy: TagSortMode = 'count',
): TagTreeNode[] {
  const byFull = new Map<string, TagTreeNode>();
  const roots: TagTreeNode[] = [];

  // Process shallower paths before deeper ones so parent nodes exist first.
  const ordered = [...tags].sort((a, b) => {
    const da = a.tag.split('/').length;
    const db = b.tag.split('/').length;
    if (da !== db) return da - db;
    return a.tag.localeCompare(b.tag);
  });

  const ensureNode = (fullTag: string, item?: VaultTagItem): TagTreeNode => {
    const existing = byFull.get(fullTag);
    if (existing) {
      if (item) {
        existing.count = item.count;
        existing.directCount = item.directCount;
        existing.occurrenceCount = item.occurrenceCount;
      }
      return existing;
    }
    const slash = fullTag.lastIndexOf('/');
    const segment = slash >= 0 ? fullTag.slice(slash + 1) : fullTag;
    const node: TagTreeNode = {
      segment,
      fullTag,
      count: item?.count ?? 0,
      directCount: item?.directCount ?? 0,
      occurrenceCount: item?.occurrenceCount ?? 0,
      children: [],
    };
    byFull.set(fullTag, node);
    if (slash >= 0) {
      const parentTag = fullTag.slice(0, slash);
      const parent = ensureNode(parentTag);
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    return node;
  };

  for (const item of ordered) {
    ensureNode(item.tag, item);
  }

  const sortNodes = (nodes: TagTreeNode[]): void => {
    nodes.sort((a, b) => {
      if (sortBy === 'count' && b.count !== a.count) {
        return b.count - a.count;
      }
      return a.segment.localeCompare(b.segment);
    });
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(roots);

  return roots;
}

/**
 * Filters a nested tag tree by a case-insensitive substring (stripping any
 * leading `#`), keeping matching nodes and any ancestor chain needed to show
 * matching subtags.
 */
export function filterTagTree(nodes: readonly TagTreeNode[], queryRaw: string): TagTreeNode[] {
  const needle = queryRaw.trim().replace(/^#+/, '').toLowerCase();
  if (!needle) return [...nodes];

  const visit = (list: readonly TagTreeNode[]): TagTreeNode[] => {
    const out: TagTreeNode[] = [];
    for (const node of list) {
      const selfMatches = node.fullTag.toLowerCase().includes(needle);
      const matchingChildren = visit(node.children);
      if (selfMatches || matchingChildren.length > 0) {
        out.push({
          ...node,
          children: selfMatches && matchingChildren.length === 0 ? node.children : matchingChildren,
        });
      }
    }
    return out;
  };

  return visit(nodes);
}
