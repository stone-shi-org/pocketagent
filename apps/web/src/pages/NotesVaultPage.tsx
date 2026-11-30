import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DocFileEntry,
  DocFilePreviewResponse,
  DocTrashEntry,
  NoteDocumentResponse,
  NoteVaultInfo,
  NoteVersionConflictDetail,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { renderMarkdown } from '../agent/markdown.js';
import { Icon } from '../components/Icon.js';
import { VaultFileTree } from '../components/VaultFileTree.js';
import { useHostApi } from '../hosts/HostContext.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { parseFrontmatter, type FrontmatterProperty } from '../notes/frontmatter.js';
import { extractEmbeddedNotePaths } from '../notes/note-markdown.js';
import {
  headingSlug,
  isImagePath,
  isMarkdownPath,
  resolveNewNotePath,
  stripMarkdownExtension,
} from '../notes/wikilink-resolver.js';

const AUTOSAVE_DEBOUNCE_MS = 800;

interface Props {
  vaultId: string;
  notePath?: string;
  onSelectNote: (notePath: string | undefined) => void;
  onComposeInVault: (cwd: string) => void;
  onOpenPlannerChat: (chatId: string) => void;
  onBack: () => void;
  onApiError: (error: unknown) => void;
}

type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';

function formatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * PA-188 (Notes 1): Full Obsidian-style Notes vault page — file tree, extended
 * Read mode (frontmatter properties, wikilinks, embeds, #tags, create-note
 * links), and Plain edit mode with debounced `baseVersion` autosave and
 * non-destructive conflict surfacing.
 */
export function NotesVaultPage({
  vaultId,
  notePath,
  onSelectNote,
  onComposeInVault,
  onOpenPlannerChat,
  onBack,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();

  const [vault, setVault] = useState<NoteVaultInfo | null>(null);
  const [entries, setEntries] = useState<DocFileEntry[]>([]);
  const [trashEntries, setTrashEntries] = useState<DocTrashEntry[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [treeOpen, setTreeOpen] = useState(true);
  const [loadingTree, setLoadingTree] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);

  // Active file state
  const [doc, setDoc] = useState<NoteDocumentResponse | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<DocFilePreviewResponse | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [propertiesOpen, setPropertiesOpen] = useState(true);

  // Editor & optimistic concurrency state
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{
    message: string;
    detail?: NoteVersionConflictDetail;
  } | null>(null);
  const [pendingHeading, setPendingHeading] = useState<string | null>(null);
  const [embeddedNotes, setEmbeddedNotes] = useState<Map<string, string>>(() => new Map());
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);

  // Refs for serialized debounced autosave (prevents self-conflicts when typing fast)
  const versionRef = useRef<string | null>(null);
  const savedContentRef = useRef<string>('');
  const draftRef = useRef<string>('');
  const activePathRef = useRef<string | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);
  const needsResaveRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conflictRef = useRef(false);
  const articleRef = useRef<HTMLElement | null>(null);

  draftRef.current = draft;
  conflictRef.current = conflict !== null;

  const loadTree = useCallback(async () => {
    try {
      const [treeRes, trashRes] = await Promise.all([
        api.getVaultTree(vaultId),
        api.listDocWorkspaceTrash(vaultId).catch(() => ({ entries: [] })),
      ]);
      setVault(treeRes.vault);
      setEntries(treeRes.entries);
      setTrashEntries(trashRes.entries);
      setTreeError(null);
    } catch (err) {
      onApiError(err);
      if (err instanceof ApiError && err.status === 404) {
        onBack();
        return;
      }
      setTreeError(err instanceof ApiError ? err.message : 'Could not load vault.');
    } finally {
      setLoadingTree(false);
    }
  }, [api, vaultId, onApiError, onBack]);

  useEffect(() => {
    setLoadingTree(true);
    void loadTree();
  }, [loadTree]);

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  /**
   * Executes one serialized save against `PUT /api/notes/vaults/:id/note` using
   * `baseVersionOverride ?? versionRef.current`. Returns true if disk matches
   * the draft (or unchanged), false on conflict or error.
   */
  const runSave = useCallback(
    async (baseVersionOverride?: string): Promise<boolean> => {
      const targetPath = activePathRef.current;
      const baseVersion = baseVersionOverride ?? versionRef.current;
      if (!targetPath || !baseVersion) return true;
      if (!baseVersionOverride && conflictRef.current) return false;

      if (inFlightSaveRef.current) {
        needsResaveRef.current = true;
        return inFlightSaveRef.current;
      }

      const contentToSave = draftRef.current;
      if (!baseVersionOverride && contentToSave === savedContentRef.current) {
        setSaveState('saved');
        return true;
      }

      setSaveState('saving');
      setSaveError(null);

      const promise = (async (): Promise<boolean> => {
        try {
          const res = await api.saveNote(vaultId, {
            path: targetPath,
            content: contentToSave,
            baseVersion,
          });
          // Only update state if we're still on the same note.
          if (activePathRef.current === targetPath) {
            versionRef.current = res.version;
            savedContentRef.current = contentToSave;
            setConflict(null);
            setDoc((prev) =>
              prev && prev.path === targetPath
                ? { ...prev, content: contentToSave, version: res.version, size: res.size, mtimeMs: res.mtimeMs }
                : prev,
            );
            if (draftRef.current === contentToSave) {
              setSaveState('saved');
            } else {
              setSaveState('dirty');
            }
          }
          return true;
        } catch (err) {
          onApiError(err);
          if (activePathRef.current === targetPath) {
            if (err instanceof ApiError && err.status === 409 && err.code === 'version_conflict') {
              setConflict({
                message: err.message,
                ...(err.conflict ? { detail: err.conflict } : {}),
              });
              setSaveState('conflict');
              return false;
            }
            setSaveError(err instanceof ApiError ? err.message : 'Could not save note.');
            setSaveState('error');
          }
          return false;
        } finally {
          inFlightSaveRef.current = null;
          if (needsResaveRef.current && !conflictRef.current && activePathRef.current === targetPath) {
            needsResaveRef.current = false;
            if (draftRef.current !== savedContentRef.current) {
              void runSave();
            }
          }
        }
      })();

      inFlightSaveRef.current = promise;
      return promise;
    },
    [api, vaultId, onApiError],
  );

  // Load selected note or attachment whenever `notePath` changes
  const loadActiveFile = useCallback(
    async (targetPath: string, initialMode?: 'read' | 'edit') => {
      cancelDebounce();
      setLoadingNote(true);
      setNoteError(null);
      setSaveError(null);
      setConflict(null);
      activePathRef.current = targetPath;

      if (isMarkdownPath(targetPath)) {
        setAttachmentPreview(null);
        try {
          const loaded = await api.readNote(vaultId, targetPath);
          if (activePathRef.current !== targetPath) return;
          setDoc(loaded);
          setDraft(loaded.content);
          savedContentRef.current = loaded.content;
          versionRef.current = loaded.version;
          setSaveState('saved');
          if (initialMode) setMode(initialMode);
        } catch (err) {
          onApiError(err);
          if (activePathRef.current === targetPath) {
            setDoc(null);
            setNoteError(err instanceof ApiError ? err.message : 'Could not load note.');
          }
        } finally {
          if (activePathRef.current === targetPath) setLoadingNote(false);
        }
      } else {
        setDoc(null);
        versionRef.current = null;
        setMode('read');
        if (isImagePath(targetPath)) {
          setAttachmentPreview(null);
          setLoadingNote(false);
        } else {
          try {
            const preview = await api.previewDocWorkspaceFile(vaultId, targetPath);
            if (activePathRef.current === targetPath) setAttachmentPreview(preview);
          } catch (err) {
            onApiError(err);
            if (activePathRef.current === targetPath) {
              setNoteError(err instanceof ApiError ? err.message : 'Could not preview file.');
            }
          } finally {
            if (activePathRef.current === targetPath) setLoadingNote(false);
          }
        }
      }
    },
    [api, vaultId, cancelDebounce, onApiError],
  );

  useEffect(() => {
    if (!notePath) {
      cancelDebounce();
      activePathRef.current = null;
      versionRef.current = null;
      setDoc(null);
      setAttachmentPreview(null);
      setConflict(null);
      setNoteError(null);
      return;
    }
    void loadActiveFile(notePath);
  }, [notePath, loadActiveFile, cancelDebounce]);

  // Cleanup debounce on unmount
  useEffect(() => () => cancelDebounce(), [cancelDebounce]);

  // Fetch embedded notes referenced via `![[note]]` in read mode
  const markdownSource = doc ? draft : '';
  const embeddedTargets = useMemo(() => {
    if (!doc || mode !== 'read') return [];
    return extractEmbeddedNotePaths(markdownSource, entries, doc.path);
  }, [doc, mode, markdownSource, entries]);

  useEffect(() => {
    if (embeddedTargets.length === 0) return;
    let cancelled = false;
    for (const target of embeddedTargets) {
      if (embeddedNotes.has(target)) continue;
      void api
        .readNote(vaultId, target)
        .then((res) => {
          if (cancelled) return;
          setEmbeddedNotes((prev) => {
            const next = new Map(prev);
            next.set(target, res.content);
            return next;
          });
        })
        .catch(() => {
          // Leave unloaded on transient failure.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, embeddedTargets, embeddedNotes]);

  // Scroll to heading after navigating via `[[note#heading]]`
  useEffect(() => {
    if (!pendingHeading || loadingNote || mode !== 'read') return;
    const container = articleRef.current;
    if (!container) return;
    const slug = headingSlug(pendingHeading);
    const el = container.querySelector<HTMLElement>(`[id="${CSS.escape(slug)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setPendingHeading(null);
  }, [pendingHeading, loadingNote, mode, doc]);

  // Keyboard shortcuts: Ctrl/Cmd+E toggles Read/Edit; Ctrl/Cmd+S saves immediately
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === 'e' && doc) {
        e.preventDefault();
        if (mode === 'edit') {
          cancelDebounce();
          void runSave().then((ok) => {
            if (ok) setMode('read');
          });
        } else {
          setMode('edit');
        }
      } else if (key === 's' && doc && mode === 'edit') {
        e.preventDefault();
        cancelDebounce();
        void runSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [doc, mode, cancelDebounce, runSave]);

  const handleDraftChange = (nextValue: string): void => {
    setDraft(nextValue);
    draftRef.current = nextValue;
    if (conflictRef.current) return;
    if (nextValue === savedContentRef.current) {
      cancelDebounce();
      setSaveState('saved');
      return;
    }
    setSaveState('dirty');
    cancelDebounce();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void runSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const handleToggleMode = async (): Promise<void> => {
    if (!doc) return;
    if (mode === 'edit') {
      cancelDebounce();
      if (draftRef.current !== savedContentRef.current) {
        const ok = await runSave();
        if (!ok) return; // Stay in edit mode when conflict banner is showing
      }
      setMode('read');
    } else {
      setMode('edit');
    }
  };

  const handleNavigateFile = async (targetPath: string, heading?: string | null): Promise<void> => {
    // Flush dirty edit before switching notes; abort switch if conflict occurs so draft is never lost.
    if (doc && activePathRef.current && draftRef.current !== savedContentRef.current) {
      cancelDebounce();
      const ok = await runSave();
      if (!ok) return;
    }
    if (heading) setPendingHeading(heading);
    if (targetPath === notePath) {
      // Same-note heading jump
      if (heading && articleRef.current) {
        const el = articleRef.current.querySelector<HTMLElement>(`[id="${CSS.escape(headingSlug(heading))}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    setMode('read');
    onSelectNote(targetPath);
  };

  const handleCreateNote = async (relPath: string, initialContent = ''): Promise<void> => {
    const created = await api.createNote(vaultId, { path: relPath, content: initialContent });
    await loadTree();
    activePathRef.current = created.path;
    setDoc(created);
    setDraft(created.content);
    savedContentRef.current = created.content;
    versionRef.current = created.version;
    setConflict(null);
    setSaveState('saved');
    setMode('edit');
    onSelectNote(created.path);
  };

  const handleCreateFolder = async (relPath: string): Promise<void> => {
    await api.mkdirDocWorkspaceFile(vaultId, { path: relPath });
    await loadTree();
  };

  const handleRenameEntry = async (fromPath: string, toPath: string): Promise<void> => {
    await api.renameDocWorkspaceFile(vaultId, { fromPath, toPath });
    await loadTree();
    if (notePath === fromPath) {
      onSelectNote(toPath);
    } else if (notePath && notePath.startsWith(`${fromPath}/`)) {
      onSelectNote(`${toPath}/${notePath.slice(fromPath.length + 1)}`);
    }
  };

  const handleDeleteEntry = async (targetPath: string): Promise<void> => {
    await api.deleteDocWorkspaceFile(vaultId, targetPath);
    await loadTree();
    if (notePath === targetPath || (notePath && notePath.startsWith(`${targetPath}/`))) {
      onSelectNote(undefined);
    }
  };

  const handleRestoreTrash = async (versionId: string): Promise<void> => {
    const res = await api.restoreDocWorkspaceTrash(vaultId, versionId);
    await loadTree();
    setTrashOpen(false);
    if (res.relPath) {
      onSelectNote(res.relPath);
    }
  };

  const handleUploadAttachment = async (file: File, dir: string): Promise<void> => {
    try {
      const uploaded = await api.uploadDocWorkspaceFile(vaultId, file, { dir });
      await loadTree();
      onSelectNote(uploaded.path);
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not upload file.');
    }
  };

  const handleArticleClick = (e: React.MouseEvent<HTMLElement>): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const noteLink = target.closest<HTMLElement>('[data-note-path]');
    if (noteLink) {
      e.preventDefault();
      const targetPath = noteLink.getAttribute('data-note-path');
      const heading = noteLink.getAttribute('data-note-heading');
      if (targetPath) void handleNavigateFile(targetPath, heading);
      return;
    }

    const createLink = target.closest<HTMLElement>('[data-note-create]');
    if (createLink && vault) {
      e.preventDefault();
      const rawTarget = createLink.getAttribute('data-note-create') ?? '';
      if (!rawTarget) return;
      const newPath = resolveNewNotePath(rawTarget, vault.obsidianConfig, notePath ?? null);
      const title = stripMarkdownExtension(newPath.split('/').pop() ?? rawTarget);
      void handleCreateNote(newPath, `# ${title}\n\n`).catch((err) => {
        onApiError(err);
        setNoteError(err instanceof ApiError ? err.message : 'Could not create note.');
      });
    }
  };

  const handleNewPocketChatHere = async (): Promise<void> => {
    if (!vault) return;
    setActionsMenuOpen(false);
    try {
      const workspacesRes = await api.listPlannerWorkspaces();
      const defaultAgent =
        workspacesRes.workspaces.find((w) => w.isDefault) ?? workspacesRes.workspaces[0];
      const chat = await api.createPlannerChat({
        ...(defaultAgent ? { workspaceId: defaultAgent.id } : {}),
        docWorkspaceId: vault.id,
      });
      onOpenPlannerChat(chat.id);
    } catch (err) {
      onApiError(err);
      setNoteError(err instanceof ApiError ? err.message : 'Could not create Pocket Agent chat.');
    }
  };

  const parsedFrontmatter = useMemo(() => parseFrontmatter(markdownSource), [markdownSource]);

  const renderedHtml = useMemo(() => {
    if (!doc || mode !== 'read') return '';
    return renderMarkdown(parsedFrontmatter.body, null, {
      entries,
      sourcePath: doc.path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
      embeddedNotes,
    });
  }, [doc, mode, parsedFrontmatter.body, entries, api, vaultId, embeddedNotes]);

  const showTreePane = isDesktop ? treeOpen : !notePath;
  const showContentPane = isDesktop || Boolean(notePath);

  return (
    <div className="app notes-vault-page">
      <header className="topbar notes-topbar">
        {isDesktop ? (
          <button
            type="button"
            className="round-btn plain"
            onClick={() => setTreeOpen((v) => !v)}
            aria-label={treeOpen ? 'Hide file tree' : 'Show file tree'}
            title={treeOpen ? 'Hide file tree' : 'Show file tree'}
          >
            <Icon name="folder" size={18} />
          </button>
        ) : notePath ? (
          <button
            type="button"
            className="round-btn plain"
            onClick={() => {
              if (doc && draftRef.current !== savedContentRef.current) {
                cancelDebounce();
                void runSave().then((ok) => {
                  if (ok) onSelectNote(undefined);
                });
              } else {
                onSelectNote(undefined);
              }
            }}
            aria-label="Back to files"
          >
            <Icon name="chevron-left" size={20} />
          </button>
        ) : (
          <button type="button" className="round-btn plain" onClick={onBack} aria-label="Back">
            <Icon name="chevron-left" size={20} />
          </button>
        )}

        <div className="notes-topbar-title">
          <strong>{vault?.name ?? 'Notes'}</strong>
          {notePath && <span className="notes-topbar-path">{notePath}</span>}
        </div>

        <span className="spacer" />

        {doc && (
          <>
            <span className={`notes-save-pill state-${saveState}`} aria-live="polite">
              {saveState === 'saving'
                ? 'Saving…'
                : saveState === 'dirty'
                  ? 'Unsaved'
                  : saveState === 'conflict'
                    ? 'Conflict'
                    : saveState === 'error'
                      ? 'Save error'
                      : 'Saved'}
            </span>
            <button
              type="button"
              className={`notes-btn small${mode === 'edit' ? ' primary' : ''}`}
              onClick={() => void handleToggleMode()}
              title={mode === 'read' ? 'Switch to Edit mode (Ctrl/Cmd+E)' : 'Switch to Read mode (Ctrl/Cmd+E)'}
            >
              <Icon name={mode === 'read' ? 'edit' : 'eye'} size={15} />
              <span>{mode === 'read' ? 'Edit' : 'Read'}</span>
            </button>
          </>
        )}

        {vault && (
          <div className="notes-menu-anchor">
            <button
              type="button"
              className="round-btn plain"
              onClick={() => setActionsMenuOpen((v) => !v)}
              aria-label="Vault actions"
              aria-expanded={actionsMenuOpen}
            >
              <Icon name="ellipsis" size={18} />
            </button>
            {actionsMenuOpen && (
              <>
                <div className="menu-backdrop" onClick={() => setActionsMenuOpen(false)} role="presentation" />
                <div className="menu project-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      onComposeInVault(vault.path);
                    }}
                  >
                    New coding chat in vault
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleNewPocketChatHere()}
                  >
                    New Pocket Agent chat in vault
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setActionsMenuOpen(false);
                      void loadTree();
                    }}
                  >
                    Refresh file tree
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </header>

      {treeError && (
        <div className="error-box" role="alert">
          {treeError}
        </div>
      )}

      <div className={`notes-vault-body${isDesktop ? ' desktop' : ' phone'}`}>
        {showTreePane && (
          <aside className="notes-tree-pane">
            {loadingTree ? (
              <div className="spinner">Loading vault…</div>
            ) : vault ? (
              <VaultFileTree
                entries={entries}
                obsidianConfig={vault.obsidianConfig}
                selectedPath={notePath ?? null}
                trashEntries={trashEntries}
                trashOpen={trashOpen}
                onToggleTrash={() => setTrashOpen((v) => !v)}
                onSelectFile={(p) => void handleNavigateFile(p)}
                onCreateNote={(p) => handleCreateNote(p, `# ${stripMarkdownExtension(p.split('/').pop() ?? 'Untitled')}\n\n`)}
                onCreateFolder={handleCreateFolder}
                onRenameEntry={handleRenameEntry}
                onDeleteEntry={handleDeleteEntry}
                onRestoreTrash={handleRestoreTrash}
                onUploadAttachment={handleUploadAttachment}
              />
            ) : null}
          </aside>
        )}

        {showContentPane && (
          <section className="notes-content-pane">
            {conflict && (
              <div className="notes-conflict-banner" role="alert">
                <div className="notes-conflict-text">
                  <strong>Save refused — newer version on disk</strong>
                  <span>
                    {conflict.detail
                      ? `Modified by ${conflict.detail.actorLabel} at ${formatTime(conflict.detail.changedAt)}. Your unsaved edits are still in the editor.`
                      : conflict.message}
                  </span>
                </div>
                <div className="notes-conflict-actions">
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => notePath && void loadActiveFile(notePath)}
                  >
                    Reload latest
                  </button>
                  {conflict.detail?.currentVersion && (
                    <button
                      type="button"
                      className="notes-btn small primary"
                      onClick={() => void runSave(conflict.detail!.currentVersion)}
                    >
                      Overwrite with mine
                    </button>
                  )}
                </div>
              </div>
            )}

            {saveError && (
              <div className="error-box" role="alert">
                {saveError}
              </div>
            )}

            {noteError && (
              <div className="error-box" role="alert">
                {noteError}
              </div>
            )}

            {loadingNote ? (
              <div className="spinner">Loading note…</div>
            ) : !notePath ? (
              <div className="notes-empty-pane">
                <Icon name="book" size={32} />
                <h3>{vault?.name ?? 'Notes vault'}</h3>
                <p>Select a note from the file tree or create a new one.</p>
                {vault && (
                  <p className="notes-vault-meta">
                    <span>{vault.workspaceLabel}</span>
                    {vault.gitBranch && <span> · {vault.gitBranch}</span>}
                    <span> · link style: {vault.obsidianConfig.linkStyle}</span>
                  </p>
                )}
              </div>
            ) : doc ? (
              mode === 'read' ? (
                <div className="notes-reader-scroll">
                  {parsedFrontmatter.properties.length > 0 && (
                    <FrontmatterPropertiesCard
                      properties={parsedFrontmatter.properties}
                      open={propertiesOpen}
                      onToggle={() => setPropertiesOpen((v) => !v)}
                    />
                  )}
                  <article
                    ref={articleRef}
                    className="notes-reader answer"
                    onClick={handleArticleClick}
                    dangerouslySetInnerHTML={{ __html: renderedHtml }}
                  />
                </div>
              ) : (
                <div className="notes-editor-wrap">
                  <textarea
                    className="notes-plain-editor"
                    value={draft}
                    onChange={(e) => handleDraftChange(e.target.value)}
                    aria-label={`Edit ${doc.name}`}
                    spellCheck
                  />
                </div>
              )
            ) : isImagePath(notePath) ? (
              <div className="notes-attachment-view">
                <img
                  src={api.docWorkspaceFileDownloadUrl(vaultId, notePath, true)}
                  alt={notePath}
                  className="notes-attachment-image"
                />
                <a
                  href={api.docWorkspaceFileDownloadUrl(vaultId, notePath, false)}
                  className="notes-btn small"
                  download
                >
                  <Icon name="download" size={14} />
                  <span>Download</span>
                </a>
              </div>
            ) : attachmentPreview ? (
              <div className="notes-attachment-view">
                {attachmentPreview.previewKind === 'pdf' ? (
                  <iframe
                    src={api.docWorkspaceFileDownloadUrl(vaultId, notePath, true)}
                    title={notePath}
                    className="notes-attachment-pdf"
                  />
                ) : attachmentPreview.text ? (
                  <pre className="notes-attachment-text">{attachmentPreview.text}</pre>
                ) : (
                  <p className="project-empty">Preview not available for this file type.</p>
                )}
                <a
                  href={api.docWorkspaceFileDownloadUrl(vaultId, notePath, false)}
                  className="notes-btn small"
                  download
                >
                  <Icon name="download" size={14} />
                  <span>Download {attachmentPreview.name}</span>
                </a>
              </div>
            ) : null}
          </section>
        )}
      </div>
    </div>
  );
}

function FrontmatterPropertiesCard({
  properties,
  open,
  onToggle,
}: {
  properties: readonly FrontmatterProperty[];
  open: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <div className="notes-properties-card">
      <button type="button" className="notes-properties-toggle" onClick={onToggle} aria-expanded={open}>
        <Icon name="chevron-down" size={14} className={`project-caret${open ? '' : ' closed'}`} />
        <span>Properties</span>
        <span className="project-count">{properties.length}</span>
      </button>
      {open && (
        <dl className="notes-properties-grid">
          {properties.map((prop) => (
            <div key={prop.key} className="notes-property-row">
              <dt className="notes-property-key">{prop.key}</dt>
              <dd className="notes-property-val">
                {prop.value.kind === 'list' ? (
                  <span className="notes-property-pills">
                    {prop.value.items.map((item, idx) => (
                      <span
                        key={`${prop.key}-${idx}`}
                        className={
                          prop.key.toLowerCase() === 'tags' || prop.key.toLowerCase() === 'tag'
                            ? 'note-tag'
                            : 'notes-property-pill'
                        }
                      >
                        {prop.key.toLowerCase() === 'tags' || prop.key.toLowerCase() === 'tag'
                          ? item.startsWith('#')
                            ? item
                            : `#${item}`
                          : item}
                      </span>
                    ))}
                  </span>
                ) : prop.value.kind === 'boolean' ? (
                  <span className="notes-property-bool">{prop.value.value ? 'true' : 'false'}</span>
                ) : prop.value.kind === 'null' ? (
                  <span className="notes-property-null">—</span>
                ) : (
                  <span>{String(prop.value.value)}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
