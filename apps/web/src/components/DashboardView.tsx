import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  DASHBOARD_WIDGET_HEIGHT_PRESETS,
  DASHBOARD_WIDGET_TYPES,
  DEFAULT_WIDGET_SPAN,
  normalizeBookmarkItems,
  normalizeVaultDashboardsConfig,
  parseDashboardDocument,
  spliceDashboardAddWidget,
  spliceDashboardMoveWidget,
  spliceDashboardRemoveWidget,
  spliceDashboardUpdateWidget,
  WIDGET_TYPE_LABELS,
  type DashboardBookmarkItem,
  type DashboardWidgetConfig,
  type DashboardWidgetHeightPreset,
  type DashboardWidgetType,
  type ParsedDashboardWidgetBlock,
  type VaultPinnedDashboard,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useVaultIcons } from '../notes/vault-icons-store.js';
import { emitVaultTreeChanged } from '../notes/vault-sidebar-bus.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import { DashboardWidgetCard } from './DashboardWidgets.js';
import { Icon } from './Icon.js';

/**
 * PA-211 (Notes v2 9): Interactive Dashboard note view (`pa-dashboard: "1.0"`).
 *
 * - Renders ordinary Markdown segments between widgets normally (sanitized via
 *   `renderMarkdown`), preserving hand-written prose across layout edits.
 * - Groups consecutive widgets into a 12-column responsive CSS grid on desktop
 *   (each widget's `layout.span` controls its column span) and a single-column
 *   stack on phone.
 * - Desktop Edit mode adds, removes, reorders (buttons + drag-and-drop), and
 *   configures widgets by splicing whole fenced blocks with `baseVersion`.
 *   Layout editing is desktop-only (phone layout editing is story 10).
 * - Pin / Unpin and "Set as landing page" update `.pocketagent-notes/vault.json`
 *   through the config API with `baseVersion`. Unpinning keeps the note on disk.
 */

type RenderGroup =
  | { kind: 'markdown'; key: string; source: string }
  | { kind: 'widget-grid'; key: string; widgets: ParsedDashboardWidgetBlock[] };

interface WidgetEditorState {
  mode: 'add' | 'edit';
  widgetIndex?: number;
  fenceKind: 'pa-widget' | 'tasks';
  type: DashboardWidgetType;
  title: string;
  span: number;
  height: DashboardWidgetHeightPreset;
  // Type-specific fields
  query: string;
  showNewTask: boolean;
  date: string;
  calendarView: 'month' | 'week';
  path: string;
  canvasMode: 'readonly' | 'static';
  folder: string;
  tag: string;
  limit: number;
  linksMode: 'backlinks' | 'graph' | 'both';
  includeUnlinked: boolean;
  heading: string;
  captureTarget: 'daily' | 'inbox' | 'task';
  captureLabel: string;
  captureDescription: string;
  captureTaskDest: 'board' | 'daily';
  captureBoardPath: string;
  captureBoardLane: string;
  captureDailyHeading: string;
  bookmarksText: string;
}

function defaultEditorStateForType(type: DashboardWidgetType): WidgetEditorState {
  return {
    mode: 'add',
    fenceKind: type === 'tasks' ? 'tasks' : 'pa-widget',
    type,
    title: WIDGET_TYPE_LABELS[type],
    span: DEFAULT_WIDGET_SPAN[type],
    height: 'auto',
    query: 'not done\nlimit 15',
    showNewTask: true,
    date: 'today',
    calendarView: 'month',
    path: '',
    canvasMode: 'readonly',
    folder: '',
    tag: '',
    limit: 10,
    linksMode: 'backlinks',
    includeUnlinked: false,
    heading: '',
    captureTarget: 'daily',
    captureLabel: '',
    captureDescription: '',
    captureTaskDest: 'board',
    captureBoardPath: '',
    captureBoardLane: '',
    captureDailyHeading: '',
    bookmarksText: '',
  };
}

function serializeBookmarksForTextarea(items: readonly DashboardBookmarkItem[]): string {
  return items
    .map((item) => {
      const target = item.url ?? item.path ?? '';
      if (!target) return '';
      return item.label && item.label !== target ? `${item.label} | ${target}` : target;
    })
    .filter(Boolean)
    .join('\n');
}

function parseBookmarksFromTextarea(raw: string): DashboardBookmarkItem[] {
  const out: DashboardBookmarkItem[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pipeIdx = trimmed.indexOf('|');
    let label: string | undefined;
    let target: string;
    if (pipeIdx > 0) {
      label = trimmed.slice(0, pipeIdx).trim() || undefined;
      target = trimmed.slice(pipeIdx + 1).trim();
    } else {
      target = trimmed;
    }
    if (!target) continue;
    if (/^https?:\/\//i.test(target)) {
      out.push({ ...(label ? { label } : {}), url: target });
    } else {
      out.push({ ...(label ? { label } : {}), path: target });
    }
  }
  return out;
}

function editorStateFromWidget(widget: ParsedDashboardWidgetBlock): WidgetEditorState {
  const type: DashboardWidgetType = widget.widgetType ?? 'tasks';
  const base = defaultEditorStateForType(type);
  const opts = widget.options;
  const str = (...keys: string[]): string => {
    for (const k of keys) {
      const v = opts[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  const num = (key: string, fallback: number): number => {
    const v = opts[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.round(n) : fallback;
  };
  const heightRaw = widget.layout.height;
  const height: DashboardWidgetHeightPreset =
    typeof heightRaw === 'string' &&
    (DASHBOARD_WIDGET_HEIGHT_PRESETS as readonly string[]).includes(heightRaw)
      ? heightRaw
      : 'auto';

  const rawCalView = str('view').toLowerCase();
  const rawCanvasMode = str('mode').toLowerCase();
  const rawLinksMode = str('mode').toLowerCase();
  const rawCapTarget = str('target').toLowerCase();
  const rawCapDest = str('taskDestination').toLowerCase();

  return {
    ...base,
    mode: 'edit',
    widgetIndex: widget.widgetIndex,
    fenceKind: widget.fenceKind,
    type,
    title: widget.title ?? WIDGET_TYPE_LABELS[type],
    span: widget.layout.span ?? DEFAULT_WIDGET_SPAN[type],
    height,
    query: widget.fenceKind === 'tasks' ? widget.source : str('query') || base.query,
    showNewTask: opts.showNewTask !== false,
    date: str('date') || 'today',
    calendarView: rawCalView === 'week' ? 'week' : 'month',
    path: str('path', 'board', 'canvas', 'note'),
    canvasMode: rawCanvasMode === 'static' ? 'static' : 'readonly',
    folder: str('folder'),
    tag: str('tag'),
    limit: num('limit', type === 'recent' ? 10 : 25),
    linksMode:
      rawLinksMode === 'graph' || rawLinksMode === 'both' ? rawLinksMode : 'backlinks',
    includeUnlinked: opts.includeUnlinked === true,
    heading: str('heading'),
    captureTarget:
      rawCapTarget === 'inbox' || rawCapTarget === 'task' ? rawCapTarget : 'daily',
    captureLabel: str('label'),
    captureDescription: str('description'),
    captureTaskDest: rawCapDest === 'daily' ? 'daily' : 'board',
    captureBoardPath: str('boardPath', 'board'),
    captureBoardLane: str('boardLane', 'lane'),
    captureDailyHeading: str('dailyHeading'),
    bookmarksText: serializeBookmarksForTextarea(normalizeBookmarkItems(opts.items)),
  };
}

function buildWidgetPayloadFromEditor(
  state: WidgetEditorState,
): { fenceKind: 'pa-widget'; config: DashboardWidgetConfig } | { fenceKind: 'tasks'; query: string } {
  if (state.type === 'tasks' && state.fenceKind === 'tasks') {
    return { fenceKind: 'tasks', query: state.query };
  }

  const options: Record<string, unknown> = {};
  switch (state.type) {
    case 'tasks':
      options.query = state.query.trim() || 'not done';
      if (!state.showNewTask) options.showNewTask = false;
      break;
    case 'day-planner':
      if (state.date.trim() && state.date.trim() !== 'today') {
        options.date = state.date.trim();
      }
      break;
    case 'calendar':
      options.view = state.calendarView;
      break;
    case 'kanban':
      if (state.path.trim()) options.path = state.path.trim();
      break;
    case 'canvas':
      if (state.path.trim()) options.path = state.path.trim();
      if (state.canvasMode === 'static') options.mode = 'static';
      break;
    case 'recent':
      if (state.folder.trim()) options.folder = state.folder.trim();
      if (state.tag.trim()) options.tag = state.tag.trim();
      options.limit = Math.max(1, Math.min(50, state.limit || 10));
      break;
    case 'links':
      if (state.path.trim()) options.path = state.path.trim();
      options.mode = state.linksMode;
      if (state.includeUnlinked) options.includeUnlinked = true;
      options.limit = Math.max(1, Math.min(100, state.limit || 25));
      break;
    case 'note':
      if (state.path.trim()) options.path = state.path.trim();
      if (state.heading.trim()) options.heading = state.heading.trim();
      break;
    case 'capture':
      options.target = state.captureTarget;
      if (state.captureLabel.trim()) options.label = state.captureLabel.trim();
      if (state.captureDescription.trim()) options.description = state.captureDescription.trim();
      if (state.captureTarget === 'task') {
        options.taskDestination = state.captureTaskDest;
        if (state.captureTaskDest === 'board') {
          if (state.captureBoardPath.trim()) options.boardPath = state.captureBoardPath.trim();
          if (state.captureBoardLane.trim()) options.boardLane = state.captureBoardLane.trim();
        } else if (state.captureDailyHeading.trim()) {
          options.dailyHeading = state.captureDailyHeading.trim();
        }
      }
      break;
    case 'bookmarks':
      options.items = parseBookmarksFromTextarea(state.bookmarksText);
      break;
  }

  return {
    fenceKind: 'pa-widget',
    config: {
      type: state.type,
      ...(state.title.trim() ? { title: state.title.trim() } : {}),
      layout: {
        span: Math.max(1, Math.min(12, state.span || DEFAULT_WIDGET_SPAN[state.type])),
        ...(state.height !== 'auto' ? { height: state.height } : {}),
      },
      options,
    },
  };
}

export default function DashboardView({
  vaultId,
  path,
  content,
  version,
  entries,
  vaultConfig,
  vault,
  onNoteSaved,
  onReloadNote,
  onNavigateNote,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const isDesktop = useIsDesktop();
  const { iconsData } = useVaultIcons(api, endpoint.id, vaultId);

  const [localContent, setLocalContent] = useState(content);
  const [localVersion, setLocalVersion] = useState(version);
  const contentRef = useRef(content);
  const versionRef = useRef(version);

  useEffect(() => {
    setLocalContent(content);
    setLocalVersion(version);
    contentRef.current = content;
    versionRef.current = version;
  }, [content, version, path]);

  const [editMode, setEditMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [widgetEditor, setWidgetEditor] = useState<WidgetEditorState | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [localVaultConfig, setLocalVaultConfig] = useState(vaultConfig);

  useEffect(() => {
    setLocalVaultConfig(vaultConfig);
  }, [vaultConfig]);

  // Turn off edit mode automatically if viewport shrinks to phone.
  useEffect(() => {
    if (!isDesktop && editMode) setEditMode(false);
  }, [isDesktop, editMode]);

  const parsed = useMemo(() => parseDashboardDocument(localContent), [localContent]);

  const groups = useMemo<RenderGroup[]>(() => {
    const out: RenderGroup[] = [];
    let widgetBuf: ParsedDashboardWidgetBlock[] = [];
    let groupSeq = 0;

    const flushWidgets = (): void => {
      if (widgetBuf.length === 0) return;
      out.push({ kind: 'widget-grid', key: `grid-${groupSeq++}`, widgets: widgetBuf });
      widgetBuf = [];
    };

    for (const seg of parsed.segments) {
      if (seg.kind === 'markdown') {
        flushWidgets();
        out.push({ kind: 'markdown', key: `md-${groupSeq++}`, source: seg.source });
      } else {
        widgetBuf.push(seg.widget);
      }
    }
    flushWidgets();
    return out;
  }, [parsed.segments]);

  const noteRenderCtx = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: path,
      resolveDownloadUrl: (p, inline) => api.docWorkspaceFileDownloadUrl(vaultId, p, inline),
    }),
    [entries, path, api, vaultId],
  );

  const dashboardsCfg = useMemo(
    () => normalizeVaultDashboardsConfig(localVaultConfig?.config.dashboards),
    [localVaultConfig],
  );
  const pinnedIndex = dashboardsCfg.pinned.findIndex((p) => p.path === path);
  const isPinned = pinnedIndex >= 0;
  const isLanding = isPinned && pinnedIndex === 0 && dashboardsCfg.landingPage;
  const configReadOnly = Boolean(
    localVaultConfig?.readOnly || localVaultConfig?.readOnlySections.includes('dashboards'),
  );

  const commitSplice = useCallback(
    async (nextContent: string) => {
      if (nextContent === contentRef.current) return;
      setSaving(true);
      setStatusError(null);
      try {
        const res = await api.saveNote(vaultId, {
          path,
          content: nextContent,
          baseVersion: versionRef.current,
        });
        contentRef.current = nextContent;
        versionRef.current = res.version;
        setLocalContent(nextContent);
        setLocalVersion(res.version);
        onNoteSaved?.({ content: nextContent, version: res.version });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          setStatusError(
            'This dashboard was modified elsewhere. Reloading the latest version from disk.',
          );
          if (onReloadNote) {
            await onReloadNote();
          }
        } else {
          setStatusError(err instanceof ApiError ? err.message : 'Could not save dashboard.');
        }
      } finally {
        setSaving(false);
      }
    },
    [api, vaultId, path, onNoteSaved, onReloadNote],
  );

  const handleTogglePin = async (): Promise<void> => {
    if (pinBusy || configReadOnly) return;
    setPinBusy(true);
    setStatusError(null);
    try {
      const cfg = localVaultConfig ?? (await api.getVaultConfig(vaultId));
      const current = normalizeVaultDashboardsConfig(cfg.config.dashboards);
      let nextPinned: VaultPinnedDashboard[];
      let nextLanding = current.landingPage;
      if (current.pinned.some((p) => p.path === path)) {
        const removingLandingTarget = current.landingPage && current.pinned[0]?.path === path;
        nextPinned = current.pinned.filter((p) => p.path !== path);
        if (removingLandingTarget || nextPinned.length === 0) nextLanding = false;
      } else {
        const existingIcon = iconsData?.icons[path]?.icon;
        nextPinned = [
          ...current.pinned,
          { path, ...(existingIcon ? { icon: existingIcon } : {}) },
        ];
      }
      const updated = await api.patchVaultConfig(vaultId, {
        baseVersion: cfg.version,
        patch: {
          dashboards: {
            pinned: nextPinned,
            landingPage: nextLanding,
          },
        },
      });
      setLocalVaultConfig(updated);
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const fresh = await api.getVaultConfig(vaultId);
          setLocalVaultConfig(fresh);
          emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
        } catch {
          // Ignore reload error.
        }
        setStatusError('Vault config changed elsewhere. Reloaded the latest state; please try again.');
      } else {
        setStatusError(err instanceof ApiError ? err.message : 'Could not update pinned dashboards.');
      }
    } finally {
      setPinBusy(false);
    }
  };

  const handleToggleLandingPage = async (): Promise<void> => {
    if (pinBusy || configReadOnly) return;
    setPinBusy(true);
    setStatusError(null);
    try {
      const cfg = localVaultConfig ?? (await api.getVaultConfig(vaultId));
      const current = normalizeVaultDashboardsConfig(cfg.config.dashboards);
      const existing = current.pinned.find((p) => p.path === path);
      const rest = current.pinned.filter((p) => p.path !== path);
      const nextLanding = !isLanding;
      const nextPinned: VaultPinnedDashboard[] = nextLanding
        ? [
            existing ?? {
              path,
              ...(iconsData?.icons[path]?.icon ? { icon: iconsData.icons[path]!.icon } : {}),
            },
            ...rest,
          ]
        : current.pinned;
      const updated = await api.patchVaultConfig(vaultId, {
        baseVersion: cfg.version,
        patch: {
          dashboards: {
            pinned: nextPinned,
            landingPage: nextLanding,
          },
        },
      });
      setLocalVaultConfig(updated);
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const fresh = await api.getVaultConfig(vaultId);
          setLocalVaultConfig(fresh);
          emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
        } catch {
          // Ignore reload error.
        }
        setStatusError('Vault config changed elsewhere. Reloaded the latest state; please try again.');
      } else {
        setStatusError(err instanceof ApiError ? err.message : 'Could not update landing page.');
      }
    } finally {
      setPinBusy(false);
    }
  };

  const handleMoveWidget = async (fromIdx: number, toIdx: number): Promise<void> => {
    const spliced = spliceDashboardMoveWidget(contentRef.current, fromIdx, toIdx);
    if (spliced.changed) {
      await commitSplice(spliced.content);
    }
  };

  const handleRemoveWidget = async (widgetIndex: number): Promise<void> => {
    const spliced = spliceDashboardRemoveWidget(contentRef.current, widgetIndex);
    if (spliced.changed) {
      await commitSplice(spliced.content);
    }
  };

  const handleSaveWidgetEditor = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!widgetEditor) return;
    const payload = buildWidgetPayloadFromEditor(widgetEditor);
    const spliced =
      widgetEditor.mode === 'add'
        ? spliceDashboardAddWidget(contentRef.current, payload)
        : spliceDashboardUpdateWidget(contentRef.current, widgetEditor.widgetIndex ?? 0, payload);
    setWidgetEditor(null);
    if (spliced.changed) {
      await commitSplice(spliced.content);
    }
  };

  const handleMarkdownClick = (e: MouseEvent<HTMLElement>): void => {
    const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[data-note-path]');
    if (!link) return;
    e.preventDefault();
    const targetPath = link.getAttribute('data-note-path');
    const targetHeading = link.getAttribute('data-note-heading') ?? undefined;
    if (targetPath) {
      onNavigateNote?.(targetPath, targetHeading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
    }
  };

  const markdownPaths = useMemo(
    () => entries.filter((e) => !e.isDir && e.path.toLowerCase().endsWith('.md')).map((e) => e.path),
    [entries],
  );
  const canvasPaths = useMemo(
    () => entries.filter((e) => !e.isDir && e.path.toLowerCase().endsWith('.canvas')).map((e) => e.path),
    [entries],
  );
  const folderPaths = useMemo(
    () => entries.filter((e) => e.isDir).map((e) => e.path),
    [entries],
  );

  return (
    <div
      className={`pa-dashboard-view${editMode ? ' editing' : ''}`}
      data-dashboard-path={path}
      data-dashboard-version={localVersion}
    >
      <div className="pa-dashboard-toolbar">
        <div className="pa-dashboard-toolbar-left">
          <button
            type="button"
            className={`notes-btn small${isPinned ? ' active' : ''}`}
            disabled={pinBusy || configReadOnly}
            onClick={() => void handleTogglePin()}
            title={isPinned ? 'Unpin from sidebar (keeps note)' : 'Pin dashboard above file tree'}
          >
            <Icon name="pin" size={13} />
            <span>{isPinned ? 'Pinned' : 'Pin'}</span>
          </button>
          {isPinned && (
            <button
              type="button"
              className={`notes-btn small${isLanding ? ' active' : ''}`}
              disabled={pinBusy || configReadOnly}
              onClick={() => void handleToggleLandingPage()}
              title={
                isLanding
                  ? 'This dashboard opens as the vault landing page'
                  : 'Make this the first pinned dashboard and open it as the vault landing page'
              }
            >
              <span>{isLanding ? 'Landing page' : 'Set as landing page'}</span>
            </button>
          )}
        </div>

        <div className="pa-dashboard-toolbar-right">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => setRefreshNonce((n) => n + 1)}
            title="Refresh widgets"
            aria-label="Refresh widgets"
          >
            <Icon name="rotate" size={13} />
          </button>
          {isDesktop && (
            <>
              {editMode && (
                <button
                  type="button"
                  className="notes-btn small primary"
                  disabled={saving}
                  onClick={() => setWidgetEditor(defaultEditorStateForType('tasks'))}
                >
                  <Icon name="plus" size={13} />
                  <span>Add widget</span>
                </button>
              )}
              <button
                type="button"
                className={`notes-btn small${editMode ? ' active' : ''}`}
                disabled={saving}
                onClick={() => setEditMode((v) => !v)}
                aria-pressed={editMode}
              >
                <Icon name="edit" size={13} />
                <span>{editMode ? 'Done editing' : 'Edit layout'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {statusError && (
        <div className="error-box pa-dashboard-error" role="alert">
          {statusError}
        </div>
      )}

      <div className="pa-dashboard-body">
        {groups.length === 0 ? (
          <div className="pa-dashboard-empty">
            <Icon name="dashboard" size={28} />
            <p>This dashboard has no widgets yet.</p>
            {isDesktop && (
              <button
                type="button"
                className="notes-btn primary"
                onClick={() => {
                  setEditMode(true);
                  setWidgetEditor(defaultEditorStateForType('tasks'));
                }}
              >
                <Icon name="plus" size={14} />
                <span>Add your first widget</span>
              </button>
            )}
          </div>
        ) : (
          groups.map((grp) => {
            if (grp.kind === 'markdown') {
              const html = renderMarkdown(grp.source, undefined, noteRenderCtx);
              return (
                <div
                  key={grp.key}
                  className="pa-dashboard-markdown notes-reader answer"
                  onClick={handleMarkdownClick}
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              );
            }

            return (
              <div key={grp.key} className="pa-dashboard-grid">
                {grp.widgets.map((widget) => {
                  const span =
                    widget.layout.span ??
                    (widget.widgetType ? DEFAULT_WIDGET_SPAN[widget.widgetType] : 6);
                  const totalWidgets = parsed.widgets.length;
                  const idx = widget.widgetIndex;

                  const editControls = editMode ? (
                    <>
                      <button
                        type="button"
                        className="notes-btn small"
                        disabled={saving || idx === 0}
                        onClick={() => void handleMoveWidget(idx, idx - 1)}
                        title="Move widget earlier"
                        aria-label={`Move widget ${idx + 1} up`}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="notes-btn small"
                        disabled={saving || idx >= totalWidgets - 1}
                        onClick={() => void handleMoveWidget(idx, idx + 1)}
                        title="Move widget later"
                        aria-label={`Move widget ${idx + 1} down`}
                      >
                        ↓
                      </button>
                      {widget.tier !== 'refuse' && (
                        <button
                          type="button"
                          className="notes-btn small"
                          disabled={saving}
                          onClick={() => setWidgetEditor(editorStateFromWidget(widget))}
                          title="Configure widget"
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className="notes-btn small danger"
                        disabled={saving}
                        onClick={() => void handleRemoveWidget(idx)}
                        title="Remove widget"
                        aria-label={`Remove widget ${idx + 1}`}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </>
                  ) : null;

                  return (
                    <div
                      key={`w-${widget.widgetIndex}-${widget.startLine}`}
                      className="pa-dashboard-cell"
                      style={{ '--pa-span': String(span) } as React.CSSProperties}
                      data-widget-span={span}
                    >
                      <DashboardWidgetCard
                        widget={widget}
                        ctx={{
                          vaultId,
                          dashboardPath: path,
                          entries,
                          vaultConfig: localVaultConfig,
                          vault,
                          iconsData,
                          refreshNonce,
                          onNavigateNote,
                          onShowSource,
                        }}
                        editing={editMode}
                        editControls={editControls}
                        draggable={editMode && !saving}
                        onDragStart={() => setDragIndex(idx)}
                        onDragOver={(e) => {
                          if (editMode && dragIndex !== null && dragIndex !== idx) {
                            e.preventDefault();
                          }
                        }}
                        onDrop={() => {
                          if (editMode && dragIndex !== null && dragIndex !== idx) {
                            const from = dragIndex;
                            setDragIndex(null);
                            void handleMoveWidget(from, idx);
                          }
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {widgetEditor && (
        <div className="sheet-backdrop" role="presentation" onClick={() => setWidgetEditor(null)}>
          <form
            className="sheet pa-widget-editor-modal"
            role="dialog"
            aria-modal="true"
            aria-label={widgetEditor.mode === 'add' ? 'Add dashboard widget' : 'Configure widget'}
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveWidgetEditor(e)}
          >
            <div className="pa-widget-editor-head">
              <h3>{widgetEditor.mode === 'add' ? 'Add widget' : 'Configure widget'}</h3>
              <button
                type="button"
                className="round-btn plain"
                onClick={() => setWidgetEditor(null)}
                aria-label="Close widget editor"
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="pa-widget-editor-body">
              <label className="pa-widget-field">
                <span>Widget type</span>
                <select
                  aria-label="Widget type"
                  value={widgetEditor.type}
                  onChange={(e) => {
                    const nextType = e.target.value as DashboardWidgetType;
                    setWidgetEditor((prev) => {
                      if (!prev) return prev;
                      const fresh = defaultEditorStateForType(nextType);
                      return {
                        ...fresh,
                        mode: prev.mode,
                        widgetIndex: prev.widgetIndex,
                      };
                    });
                  }}
                >
                  {DASHBOARD_WIDGET_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {WIDGET_TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              </label>

              {widgetEditor.type === 'tasks' && (
                <label className="pa-widget-field checkbox">
                  <input
                    type="checkbox"
                    checked={widgetEditor.fenceKind === 'tasks'}
                    onChange={(e) =>
                      setWidgetEditor((prev) =>
                        prev ? { ...prev, fenceKind: e.target.checked ? 'tasks' : 'pa-widget' } : prev,
                      )
                    }
                  />
                  <span>Use native Obsidian Tasks block (```tasks)</span>
                </label>
              )}

              {!(widgetEditor.type === 'tasks' && widgetEditor.fenceKind === 'tasks') && (
                <>
                  <label className="pa-widget-field">
                    <span>Title</span>
                    <input
                      type="text"
                      value={widgetEditor.title}
                      onChange={(e) =>
                        setWidgetEditor((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                      }
                      placeholder={WIDGET_TYPE_LABELS[widgetEditor.type]}
                    />
                  </label>

                  <div className="pa-widget-field-row">
                    <label className="pa-widget-field">
                      <span>Width (columns of 12)</span>
                      <select
                        aria-label="Width (columns of 12)"
                        value={widgetEditor.span}
                        onChange={(e) =>
                          setWidgetEditor((prev) =>
                            prev ? { ...prev, span: Number(e.target.value) } : prev,
                          )
                        }
                      >
                        <option value={3}>Quarter (3)</option>
                        <option value={4}>One third (4)</option>
                        <option value={6}>Half (6)</option>
                        <option value={8}>Two thirds (8)</option>
                        <option value={12}>Full width (12)</option>
                      </select>
                    </label>

                    <label className="pa-widget-field">
                      <span>Height</span>
                      <select
                        aria-label="Height"
                        value={widgetEditor.height}
                        onChange={(e) =>
                          setWidgetEditor((prev) =>
                            prev
                              ? { ...prev, height: e.target.value as DashboardWidgetHeightPreset }
                              : prev,
                          )
                        }
                      >
                        <option value="auto">Auto</option>
                        <option value="sm">Small (240px)</option>
                        <option value="md">Medium (360px)</option>
                        <option value="lg">Large (500px)</option>
                        <option value="xl">Extra large (680px)</option>
                      </select>
                    </label>
                  </div>
                </>
              )}

              {/* Type-specific options */}
              {widgetEditor.type === 'tasks' && (
                <label className="pa-widget-field">
                  <span>Tasks query (one clause per line)</span>
                  <textarea
                    rows={4}
                    value={widgetEditor.query}
                    onChange={(e) =>
                      setWidgetEditor((prev) => (prev ? { ...prev, query: e.target.value } : prev))
                    }
                    placeholder={'not done\ndue before next week\nsort by due\nlimit 15'}
                  />
                </label>
              )}

              {widgetEditor.type === 'day-planner' && (
                <label className="pa-widget-field">
                  <span>Date (today or YYYY-MM-DD)</span>
                  <input
                    type="text"
                    value={widgetEditor.date}
                    onChange={(e) =>
                      setWidgetEditor((prev) => (prev ? { ...prev, date: e.target.value } : prev))
                    }
                    placeholder="today"
                  />
                </label>
              )}

              {widgetEditor.type === 'calendar' && (
                <label className="pa-widget-field">
                  <span>Calendar range</span>
                  <select
                    value={widgetEditor.calendarView}
                    onChange={(e) =>
                      setWidgetEditor((prev) =>
                        prev
                          ? { ...prev, calendarView: e.target.value === 'week' ? 'week' : 'month' }
                          : prev,
                      )
                    }
                  >
                    <option value="month">Month</option>
                    <option value="week">Week</option>
                  </select>
                </label>
              )}

              {(widgetEditor.type === 'kanban' ||
                widgetEditor.type === 'canvas' ||
                widgetEditor.type === 'note' ||
                widgetEditor.type === 'links') && (
                <label className="pa-widget-field">
                  <span>
                    {widgetEditor.type === 'canvas'
                      ? 'Canvas file path'
                      : widgetEditor.type === 'kanban'
                        ? 'Kanban board path'
                        : 'Note path'}
                  </span>
                  <input
                    type="text"
                    list={widgetEditor.type === 'canvas' ? 'pa-canvas-paths' : 'pa-md-paths'}
                    value={widgetEditor.path}
                    onChange={(e) =>
                      setWidgetEditor((prev) => (prev ? { ...prev, path: e.target.value } : prev))
                    }
                    placeholder={
                      widgetEditor.type === 'canvas'
                        ? 'Diagrams/Architecture.canvas'
                        : 'Projects/Roadmap.md'
                    }
                  />
                  <datalist id="pa-md-paths">
                    {markdownPaths.slice(0, 200).map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                  <datalist id="pa-canvas-paths">
                    {canvasPaths.slice(0, 200).map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                </label>
              )}

              {widgetEditor.type === 'canvas' && (
                <label className="pa-widget-field">
                  <span>Render mode</span>
                  <select
                    value={widgetEditor.canvasMode}
                    onChange={(e) =>
                      setWidgetEditor((prev) =>
                        prev
                          ? { ...prev, canvasMode: e.target.value === 'static' ? 'static' : 'readonly' }
                          : prev,
                      )
                    }
                  >
                    <option value="readonly">Interactive pan &amp; zoom</option>
                    <option value="static">Static thumbnail</option>
                  </select>
                </label>
              )}

              {widgetEditor.type === 'recent' && (
                <>
                  <div className="pa-widget-field-row">
                    <label className="pa-widget-field">
                      <span>Folder filter (optional)</span>
                      <input
                        type="text"
                        list="pa-folder-paths"
                        value={widgetEditor.folder}
                        onChange={(e) =>
                          setWidgetEditor((prev) =>
                            prev ? { ...prev, folder: e.target.value } : prev,
                          )
                        }
                        placeholder="Projects"
                      />
                      <datalist id="pa-folder-paths">
                        {folderPaths.slice(0, 200).map((p) => (
                          <option key={p} value={p} />
                        ))}
                      </datalist>
                    </label>
                    <label className="pa-widget-field">
                      <span>Tag filter (optional)</span>
                      <input
                        type="text"
                        value={widgetEditor.tag}
                        onChange={(e) =>
                          setWidgetEditor((prev) => (prev ? { ...prev, tag: e.target.value } : prev))
                        }
                        placeholder="#work"
                      />
                    </label>
                  </div>
                  <label className="pa-widget-field">
                    <span>Max items</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={widgetEditor.limit}
                      onChange={(e) =>
                        setWidgetEditor((prev) =>
                          prev ? { ...prev, limit: Number(e.target.value) || 10 } : prev,
                        )
                      }
                    />
                  </label>
                </>
              )}

              {widgetEditor.type === 'links' && (
                <>
                  <label className="pa-widget-field">
                    <span>Display mode</span>
                    <select
                      value={widgetEditor.linksMode}
                      onChange={(e) =>
                        setWidgetEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                linksMode: e.target.value as 'backlinks' | 'graph' | 'both',
                              }
                            : prev,
                        )
                      }
                    >
                      <option value="backlinks">Backlinks list</option>
                      <option value="graph">Local link graph</option>
                      <option value="both">Graph + backlinks</option>
                    </select>
                  </label>
                  <label className="pa-widget-field checkbox">
                    <input
                      type="checkbox"
                      checked={widgetEditor.includeUnlinked}
                      onChange={(e) =>
                        setWidgetEditor((prev) =>
                          prev ? { ...prev, includeUnlinked: e.target.checked } : prev,
                        )
                      }
                    />
                    <span>Include unlinked mentions</span>
                  </label>
                </>
              )}

              {widgetEditor.type === 'note' && (
                <label className="pa-widget-field">
                  <span>Heading section (optional)</span>
                  <input
                    type="text"
                    value={widgetEditor.heading}
                    onChange={(e) =>
                      setWidgetEditor((prev) => (prev ? { ...prev, heading: e.target.value } : prev))
                    }
                    placeholder="This Week"
                  />
                </label>
              )}

              {widgetEditor.type === 'capture' && (
                <>
                  <label className="pa-widget-field">
                    <span>Capture target</span>
                    <select
                      value={widgetEditor.captureTarget}
                      onChange={(e) =>
                        setWidgetEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                captureTarget: e.target.value as 'daily' | 'inbox' | 'task',
                              }
                            : prev,
                        )
                      }
                    >
                      <option value="daily">Today&apos;s daily note</option>
                      <option value="inbox">Inbox note</option>
                      <option value="task">Quick task</option>
                    </select>
                  </label>
                  <label className="pa-widget-field">
                    <span>Button label (optional)</span>
                    <input
                      type="text"
                      value={widgetEditor.captureLabel}
                      onChange={(e) =>
                        setWidgetEditor((prev) =>
                          prev ? { ...prev, captureLabel: e.target.value } : prev,
                        )
                      }
                      placeholder="Quick capture"
                    />
                  </label>
                  {widgetEditor.captureTarget === 'task' && (
                    <div className="pa-widget-field-row">
                      <label className="pa-widget-field">
                        <span>Task destination</span>
                        <select
                          value={widgetEditor.captureTaskDest}
                          onChange={(e) =>
                            setWidgetEditor((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    captureTaskDest: e.target.value === 'daily' ? 'daily' : 'board',
                                  }
                                : prev,
                            )
                          }
                        >
                          <option value="board">Kanban board</option>
                          <option value="daily">Daily note</option>
                        </select>
                      </label>
                      {widgetEditor.captureTaskDest === 'board' ? (
                        <label className="pa-widget-field">
                          <span>Board path (optional)</span>
                          <input
                            type="text"
                            list="pa-md-paths"
                            value={widgetEditor.captureBoardPath}
                            onChange={(e) =>
                              setWidgetEditor((prev) =>
                                prev ? { ...prev, captureBoardPath: e.target.value } : prev,
                              )
                            }
                            placeholder="Projects/Board.md"
                          />
                        </label>
                      ) : (
                        <label className="pa-widget-field">
                          <span>Daily heading (optional)</span>
                          <input
                            type="text"
                            value={widgetEditor.captureDailyHeading}
                            onChange={(e) =>
                              setWidgetEditor((prev) =>
                                prev ? { ...prev, captureDailyHeading: e.target.value } : prev,
                              )
                            }
                            placeholder="## Tasks"
                          />
                        </label>
                      )}
                    </div>
                  )}
                </>
              )}

              {widgetEditor.type === 'bookmarks' && (
                <label className="pa-widget-field">
                  <span>Bookmarks (one per line: `Label | path-or-url`)</span>
                  <textarea
                    rows={5}
                    value={widgetEditor.bookmarksText}
                    onChange={(e) =>
                      setWidgetEditor((prev) =>
                        prev ? { ...prev, bookmarksText: e.target.value } : prev,
                      )
                    }
                    placeholder={'Roadmap | Projects/Roadmap.md\nDocs | https://example.com'}
                  />
                </label>
              )}
            </div>

            <div className="pa-widget-editor-foot">
              <button type="button" className="notes-btn" onClick={() => setWidgetEditor(null)}>
                Cancel
              </button>
              <button type="submit" className="notes-btn primary" disabled={saving}>
                {widgetEditor.mode === 'add' ? 'Add widget' : 'Save widget'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
