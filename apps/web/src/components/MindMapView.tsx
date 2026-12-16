import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  findMindMapNodeBySignature,
  getMindMapNodeTextPath,
  parseMindMap,
  spliceMindMapAddChild,
  spliceMindMapAddSibling,
  spliceMindMapDeleteNode,
  spliceMindMapMoveNode,
  spliceMindMapRenameNode,
  type MindMapMovePosition,
  type MindMapSpliceResult,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useHostApi } from '../hosts/HostContext.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import { baseNameOf, stripMarkdownExtension } from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';
import { MindMapCanvas } from './MindMapCanvas.js';

/**
 * PA-208 (Notes v2 6): Registered Mind Map note view for `mindmap-plugin`
 * frontmatter (Enhancing Mindmap v0.2.5 and Markmind v3.7.5).
 *
 * - `mindmap-plugin: basic` -> Interactive mind map canvas (editable on desktop
 *   with minimal line splices + `baseVersion` conflict safety; view-only on phone).
 * - `mindmap-plugin: rich` (Markmind JSON format) or unparseable body ->
 *   Falls back to rendered Markdown with an explanatory note and Source toggle.
 * - Never writes on open/close when no edits are made (byte-identical).
 */

interface MindMapSpliceOperation {
  label: string;
  apply: (md: string) => MindMapSpliceResult;
  /** Semantic conflict-safe re-application on freshly reloaded Markdown. */
  reapply?: (freshMd: string) => MindMapSpliceResult | null;
  /** When true, auto-opens inline rename on `result.targetStartLine` after save. */
  editInserted?: boolean;
}

export default function MindMapView({
  vaultId,
  path,
  content,
  version,
  entries,
  onNoteSaved,
  onReloadNote,
  onNavigateNote,
  onShowMarkdown,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();

  // Keep a local mirror of content/version so serialized mutations stay consistent.
  const [localContent, setLocalContent] = useState(content);
  const [localVersion, setLocalVersion] = useState(version);
  const contentRef = useRef(localContent);
  const versionRef = useRef(localVersion);

  useEffect(() => {
    setLocalContent(content);
    setLocalVersion(version);
    contentRef.current = content;
    versionRef.current = version;
  }, [content, version, path]);

  const fallbackTitle = useMemo(() => stripMarkdownExtension(baseNameOf(path)) || 'Mind Map', [path]);
  const parsed = useMemo(
    () => parseMindMap(localContent, { fallbackTitle }),
    [localContent, fallbackTitle],
  );

  const [saving, setSaving] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    tone: 'info' | 'conflict' | 'error';
    message: string;
  } | null>(null);
  const [pendingEditNodeId, setPendingEditNodeId] = useState<string | null>(null);

  // Serialized mutation queue so rapid keyboard/drag edits never race on `baseVersion`.
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    }),
    [api, entries, path, vaultId],
  );

  const commitSplice = useCallback(
    (op: MindMapSpliceOperation): void => {
      const run = async (): Promise<void> => {
        const curContent = contentRef.current;
        const curVersion = versionRef.current;
        const res = op.apply(curContent);
        if (!res.changed) return;

        setSaving(true);
        setStatusNotice(null);
        try {
          const saved = await api.saveNote(vaultId, {
            path,
            content: res.content,
            baseVersion: curVersion,
          });
          contentRef.current = res.content;
          versionRef.current = saved.version;
          setLocalContent(res.content);
          setLocalVersion(saved.version);
          onNoteSaved?.({ content: res.content, version: saved.version });
          if (op.editInserted && typeof res.targetStartLine === 'number') {
            setPendingEditNodeId(`line:${res.targetStartLine}`);
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === 'version_conflict') {
            try {
              const fresh = await api.readNote(vaultId, path);
              contentRef.current = fresh.content;
              versionRef.current = fresh.version;
              setLocalContent(fresh.content);
              setLocalVersion(fresh.version);
              onNoteSaved?.({ content: fresh.content, version: fresh.version });

              if (op.reapply) {
                const reapplied = op.reapply(fresh.content);
                if (reapplied && reapplied.changed) {
                  try {
                    const retrySaved = await api.saveNote(vaultId, {
                      path,
                      content: reapplied.content,
                      baseVersion: fresh.version,
                    });
                    contentRef.current = reapplied.content;
                    versionRef.current = retrySaved.version;
                    setLocalContent(reapplied.content);
                    setLocalVersion(retrySaved.version);
                    onNoteSaved?.({ content: reapplied.content, version: retrySaved.version });
                    if (op.editInserted && typeof reapplied.targetStartLine === 'number') {
                      setPendingEditNodeId(`line:${reapplied.targetStartLine}`);
                    }
                    setStatusNotice({
                      tone: 'info',
                      message: `Mind map updated externally — "${op.label}" was re-applied cleanly.`,
                    });
                    return;
                  } catch {
                    // Fall through to conflict report without overwriting external edits.
                  }
                }
              }

              setStatusNotice({
                tone: 'conflict',
                message: `Mind map changed on disk while applying "${op.label}". Reloaded the latest note without overwriting external edits.`,
              });
            } catch (reloadErr) {
              setStatusNotice({
                tone: 'error',
                message:
                  reloadErr instanceof Error
                    ? `Version conflict and reload failed: ${reloadErr.message}`
                    : 'Note changed externally; reload to see the latest version.',
              });
            }
          } else {
            setStatusNotice({
              tone: 'error',
              message: err instanceof Error ? err.message : `Failed to save "${op.label}".`,
            });
          }
        } finally {
          setSaving(false);
        }
      };

      saveChainRef.current = saveChainRef.current.then(run, run);
    },
    [api, onNoteSaved, path, vaultId],
  );

  // ---- Desktop Node Edit Handlers -------------------------------------------

  const handleRenameNode = useCallback(
    (nodeId: string, newText: string) => {
      if (!isDesktop) return;
      const curParsed = parseMindMap(contentRef.current, { fallbackTitle });
      const node = curParsed.nodesById[nodeId];
      if (!node || node.kind === 'virtual') return;
      const textPath = getMindMapNodeTextPath(curParsed, nodeId);
      const rawLines = node.rawLines;
      commitSplice({
        label: 'rename node',
        apply: (md) => spliceMindMapRenameNode(md, nodeId, newText),
        reapply: (freshMd) => {
          const found = findMindMapNodeBySignature(freshMd, textPath, rawLines);
          return found ? spliceMindMapRenameNode(freshMd, found.id, newText) : null;
        },
      });
    },
    [commitSplice, fallbackTitle, isDesktop],
  );

  const handleAddSibling = useCallback(
    (nodeId: string) => {
      if (!isDesktop) return;
      const curParsed = parseMindMap(contentRef.current, { fallbackTitle });
      const node = curParsed.nodesById[nodeId];
      if (!node || node.kind === 'virtual') return;
      const textPath = getMindMapNodeTextPath(curParsed, nodeId);
      const rawLines = node.rawLines;
      commitSplice({
        label: 'add sibling node',
        editInserted: true,
        apply: (md) => spliceMindMapAddSibling(md, nodeId, 'New node'),
        reapply: (freshMd) => {
          const found = findMindMapNodeBySignature(freshMd, textPath, rawLines);
          return found ? spliceMindMapAddSibling(freshMd, found.id, 'New node') : null;
        },
      });
    },
    [commitSplice, fallbackTitle, isDesktop],
  );

  const handleAddChild = useCallback(
    (parentNodeId: string) => {
      if (!isDesktop) return;
      const curParsed = parseMindMap(contentRef.current, { fallbackTitle });
      const parent = curParsed.nodesById[parentNodeId];
      if (!parent) return;
      const isVirtual = parent.kind === 'virtual';
      const textPath = isVirtual ? [] : getMindMapNodeTextPath(curParsed, parentNodeId);
      const rawLines = parent.rawLines;
      commitSplice({
        label: 'add child node',
        editInserted: true,
        apply: (md) => spliceMindMapAddChild(md, parentNodeId, 'New node'),
        reapply: (freshMd) => {
          if (isVirtual) return spliceMindMapAddChild(freshMd, 'virtual-root', 'New node');
          const found = findMindMapNodeBySignature(freshMd, textPath, rawLines);
          return found ? spliceMindMapAddChild(freshMd, found.id, 'New node') : null;
        },
      });
    },
    [commitSplice, fallbackTitle, isDesktop],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      if (!isDesktop) return;
      const curParsed = parseMindMap(contentRef.current, { fallbackTitle });
      const node = curParsed.nodesById[nodeId];
      if (!node || node.kind === 'virtual') return;
      const textPath = getMindMapNodeTextPath(curParsed, nodeId);
      const rawLines = node.rawLines;
      commitSplice({
        label: 'delete node',
        apply: (md) => spliceMindMapDeleteNode(md, nodeId),
        reapply: (freshMd) => {
          const found = findMindMapNodeBySignature(freshMd, textPath, rawLines);
          return found ? spliceMindMapDeleteNode(freshMd, found.id) : null;
        },
      });
    },
    [commitSplice, fallbackTitle, isDesktop],
  );

  const handleMoveNode = useCallback(
    (sourceNodeId: string, targetNodeId: string, position: MindMapMovePosition) => {
      if (!isDesktop) return;
      const curParsed = parseMindMap(contentRef.current, { fallbackTitle });
      const source = curParsed.nodesById[sourceNodeId];
      const target = curParsed.nodesById[targetNodeId];
      if (!source || !target || source.kind === 'virtual') return;
      const srcPath = getMindMapNodeTextPath(curParsed, sourceNodeId);
      const srcRaw = source.rawLines;
      const tgtIsVirtual = target.kind === 'virtual';
      const tgtPath = tgtIsVirtual ? [] : getMindMapNodeTextPath(curParsed, targetNodeId);
      const tgtRaw = target.rawLines;

      commitSplice({
        label: position === 'inside' ? 'reparent subtree' : 'reorder subtree',
        apply: (md) => spliceMindMapMoveNode(md, sourceNodeId, targetNodeId, position),
        reapply: (freshMd) => {
          const freshSrc = findMindMapNodeBySignature(freshMd, srcPath, srcRaw);
          if (!freshSrc) return null;
          if (tgtIsVirtual) {
            return spliceMindMapMoveNode(freshMd, freshSrc.id, 'virtual-root', position);
          }
          const freshTgt = findMindMapNodeBySignature(freshMd, tgtPath, tgtRaw);
          return freshTgt ? spliceMindMapMoveNode(freshMd, freshSrc.id, freshTgt.id, position) : null;
        },
      });
    },
    [commitSplice, fallbackTitle, isDesktop],
  );

  // ---- Fallback Markdown rendering for Markmind `rich` or unparseable body --

  const fallbackMarkdownHtml = useMemo(() => {
    if (parsed.mode === 'basic' && parsed.hasTree) return '';
    const { body } = parseFrontmatter(localContent);
    return renderMarkdown(body, null, noteRenderContext);
  }, [localContent, noteRenderContext, parsed.hasTree, parsed.mode]);

  const handleFallbackArticleClick = (e: MouseEvent<HTMLElement>): void => {
    const anchor = (e.target as HTMLElement | null)?.closest('a') as HTMLAnchorElement | null;
    if (!anchor) return;
    const notePath = anchor.getAttribute('data-note-path');
    if (notePath) {
      e.preventDefault();
      onNavigateNote?.(
        notePath,
        anchor.getAttribute('data-note-heading') || undefined,
        e.metaKey || e.ctrlKey ? { newTab: true } : undefined,
      );
      return;
    }
    const createTarget = anchor.getAttribute('data-note-create');
    if (createTarget) {
      e.preventDefault();
      onNavigateNote?.(createTarget);
    }
  };

  if (parsed.mode === 'rich' || parsed.mode === 'other') {
    const modeLabel = parsed.pluginValue ?? parsed.mode;
    return (
      <div className="mm-view mm-view-fallback" data-mindmap-fallback={parsed.mode}>
        <div className="mm-fallback-banner" role="note">
          <Icon name="info" size={16} />
          <div className="mm-fallback-banner-body">
            <strong>
              {parsed.mode === 'rich'
                ? 'Markmind rich mode is not Markdown-based'
                : `Unsupported mindmap-plugin mode (${modeLabel})`}
            </strong>
            <span>
              {parsed.mode === 'rich'
                ? 'This note uses Markmind rich mode (embedded JSON data rather than headings and lists). Showing as plain Markdown to keep the file intact.'
                : 'Only Markdown-based mindmap-plugin: basic notes are rendered as interactive mind maps. Showing as plain Markdown.'}
            </span>
          </div>
          <div className="mm-fallback-actions">
            {onShowMarkdown && (
              <button type="button" className="notes-btn small" onClick={onShowMarkdown}>
                Markdown
              </button>
            )}
            {onShowSource && (
              <button type="button" className="notes-btn small" onClick={onShowSource}>
                Source
              </button>
            )}
          </div>
        </div>
        <article
          className="notes-reader answer mm-fallback-markdown"
          onClick={handleFallbackArticleClick}
          dangerouslySetInnerHTML={{ __html: fallbackMarkdownHtml }}
        />
      </div>
    );
  }

  if (!parsed.hasTree || !parsed.root) {
    return (
      <div className="mm-view mm-view-fallback" data-mindmap-fallback="unparseable">
        <div className="mm-fallback-banner" role="note">
          <Icon name="info" size={16} />
          <div className="mm-fallback-banner-body">
            <strong>No mind map headings or lists found</strong>
            <span>
              Enhancing Mindmap basic mode builds its tree from Markdown headings and nested lists.
              Showing plain Markdown instead.
            </span>
          </div>
          <div className="mm-fallback-actions">
            {onShowSource && (
              <button type="button" className="notes-btn small" onClick={onShowSource}>
                Edit Source
              </button>
            )}
          </div>
        </div>
        {fallbackMarkdownHtml.trim().length > 0 ? (
          <article
            className="notes-reader answer mm-fallback-markdown"
            onClick={handleFallbackArticleClick}
            dangerouslySetInnerHTML={{ __html: fallbackMarkdownHtml }}
          />
        ) : (
          <div className="mm-empty-state">
            <p>This mind map note has no headings or list items yet.</p>
          </div>
        )}
      </div>
    );
  }

  const badgeParts: string[] = [];
  if (parsed.displayMode) badgeParts.push(`Markmind: ${parsed.displayMode}`);
  if (!isDesktop) badgeParts.push('View only on phone');
  const badge = badgeParts.length > 0 ? badgeParts.join(' · ') : null;

  return (
    <div className="mm-view" data-mindmap-mode="basic">
      {statusNotice && (
        <div className={`mm-notice ${statusNotice.tone}`} role="status">
          <span>{statusNotice.message}</span>
          {statusNotice.tone === 'conflict' && onReloadNote && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => void onReloadNote()}
            >
              Reload
            </button>
          )}
          <button
            type="button"
            className="notes-btn small"
            onClick={() => setStatusNotice(null)}
            aria-label="Dismiss notice"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      <MindMapCanvas
        parsed={parsed}
        noteRenderContext={noteRenderContext}
        editable={isDesktop}
        saving={saving}
        badge={badge}
        pendingEditNodeId={pendingEditNodeId}
        onPendingEditHandled={() => setPendingEditNodeId(null)}
        onNavigateNote={onNavigateNote}
        onRenameNode={handleRenameNode}
        onAddSibling={handleAddSibling}
        onAddChild={handleAddChild}
        onDeleteNode={handleDeleteNode}
        onMoveNode={handleMoveNode}
      />
    </div>
  );
}
