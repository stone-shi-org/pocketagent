import {
  CALENDAR_VIRTUAL_PATH,
  CANVAS_EXTENSIONS,
  DASHBOARD_FORMAT_ID,
  DASHBOARD_FRONTMATTER_KEY,
  DASHBOARD_SUPPORTED_VERSION,
  EXCALIDRAW_EXTENSIONS,
  EXCALIDRAW_FRONTMATTER_KEY,
  INK_NOTEBOOK_EXTENSIONS,
  INK_NOTEBOOK_FORMAT_ID,
  INK_NOTEBOOK_FRONTMATTER_KEY,
  INK_NOTEBOOK_SUPPORTED_VERSION,
  KANBAN_FRONTMATTER_KEY,
  KNOWLEDGE_HUB_VIRTUAL_PATH,
  MINDMAP_FENCE_LANGUAGES,
  MINDMAP_FRONTMATTER_KEY,
  TASKS_FENCE_LANGUAGE,
  VAULT_SETTINGS_VIRTUAL_PATH,
  WIDGET_FENCE_LANGUAGE,
  WIDGET_FORMAT_ID,
  WIDGET_SUPPORTED_VERSION,
} from '@pocketagent/protocol';
import { defaultNoteViewRegistry } from './view-registry.js';

/**
 * PA-206 / PA-207 / PA-208: Registers built-in Notes v2 custom views into
 * `defaultNoteViewRegistry`. Idempotent so importing it from multiple entry
 * points (or tests) safely registers each view once.
 */

let registered = false;

export function registerBuiltInNoteViews(): void {
  if (registered) return;
  registered = true;

  // PA-206: Obsidian Kanban board view (`kanban-plugin: basic` / `board` / `table` / `list`).
  // Borrowed plugin format — intentionally omits `formatVersion` (no PA stamp).
  defaultNoteViewRegistry.registerNoteView({
    id: 'kanban-board',
    label: 'Board',
    match: {
      kind: 'frontmatter',
      key: KANBAN_FRONTMATTER_KEY,
      matchValue: (prop) => {
        if (prop.value.kind === 'null') return false;
        if (prop.value.kind === 'boolean') return prop.value.value;
        if (prop.value.kind === 'string') return prop.value.value.trim().length > 0;
        return true;
      },
    },
    loader: () => import('../components/KanbanBoardView.js'),
  });

  // PA-207: Calendar (year/month/week/day) & Day Planner timeline virtual view
  // (`#/notes/<vaultId>/calendar`). No new data format; view over existing vault files.
  defaultNoteViewRegistry.registerVirtualView({
    id: 'calendar',
    label: 'Calendar',
    icon: 'calendar',
    virtualPath: CALENDAR_VIRTUAL_PATH,
    loader: () => import('../components/CalendarView.js'),
  });

  // PA-332 (Notes Knowledge Studio, Phase 6): Opt-in Knowledge Hub virtual page
  // (`#/notes/<vaultId>/__knowledge__`), lazily loaded so non-opt-in vaults pay zero bundle cost.
  defaultNoteViewRegistry.registerVirtualView({
    id: 'knowledge-hub',
    label: 'Knowledge Hub',
    icon: 'brain',
    virtualPath: KNOWLEDGE_HUB_VIRTUAL_PATH,
    loader: () => import('../components/KnowledgeHubView.js'),
  });

  // Per-vault settings page (`#/notes/<vaultId>/settings`) hosting Search &
  // Semantic Embeddings, General, AI & Agent Edits, Git Sync, and Calendar options.
  defaultNoteViewRegistry.registerVirtualView({
    id: 'vault-settings',
    label: 'Vault Settings',
    icon: 'settings',
    virtualPath: VAULT_SETTINGS_VIRTUAL_PATH,
    loader: () => import('../components/VaultSettingsView.js'),
  });

  // PA-208: Enhancing Mindmap (v0.2.5) / Markmind (v3.7.5) mind map view
  // (`mindmap-plugin: basic` -> interactive mind map; `mindmap-plugin: rich` ->
  // Markdown fallback with an explanatory note). Borrowed plugin format — no PA stamp.
  defaultNoteViewRegistry.registerNoteView({
    id: 'mindmap',
    label: 'Mind Map',
    match: {
      kind: 'frontmatter',
      key: MINDMAP_FRONTMATTER_KEY,
      matchValue: (prop) => {
        if (prop.value.kind === 'null') return false;
        if (prop.value.kind === 'boolean') return prop.value.value;
        if (prop.value.kind === 'string') return prop.value.value.trim().length > 0;
        return true;
      },
    },
    loader: () => import('../components/MindMapView.js'),
  });

  // PA-208: Read-only fenced code blocks (`mindmap` / `markmap`) anywhere in a note.
  defaultNoteViewRegistry.registerBlockView({
    id: 'mindmap-block',
    label: 'Mind Map',
    match: {
      kind: 'fenced-block',
      languages: MINDMAP_FENCE_LANGUAGES,
    },
    loader: () => import('../components/MindMapBlockView.js'),
  });

  // PA-209: Obsidian Excalidraw plugin v2.29.4 drawings (`.excalidraw.md` and
  // plain `.excalidraw` JSON files, plus `.md` files with `excalidraw-plugin: parsed`
  // frontmatter). Lazily loads `@excalidraw/excalidraw` so main bundle is unaffected.
  // Borrowed plugin format — intentionally omits `formatVersion` (no PA stamp).
  const excalidrawLoader = () => import('../components/ExcalidrawView.js');
  defaultNoteViewRegistry.registerNoteView({
    id: 'excalidraw',
    label: 'Drawing',
    priority: 25,
    match: {
      kind: 'extension',
      extensions: EXCALIDRAW_EXTENSIONS,
    },
    loader: excalidrawLoader,
  });

  defaultNoteViewRegistry.registerNoteView({
    id: 'excalidraw-frontmatter',
    label: 'Drawing',
    priority: 20,
    match: {
      kind: 'frontmatter',
      key: EXCALIDRAW_FRONTMATTER_KEY,
      matchValue: (prop) => {
        if (prop.value.kind === 'null') return false;
        if (prop.value.kind === 'boolean') return prop.value.value;
        if (prop.value.kind === 'string') return prop.value.value.trim().length > 0;
        return true;
      },
    },
    loader: excalidrawLoader,
  });

  // PA-210: JSON Canvas 1.0 (`.canvas`) interactive view and basic desktop editing.
  // Borrowed open spec (jsoncanvas.org) — intentionally omits `formatVersion` (no PA stamp).
  defaultNoteViewRegistry.registerNoteView({
    id: 'json-canvas',
    label: 'Canvas',
    priority: 25,
    match: {
      kind: 'extension',
      extensions: CANVAS_EXTENSIONS,
    },
    loader: () => import('../components/JsonCanvasView.js'),
  });

  // PA-296: PDF-backed Ink Notebook (`.ink.md`) — lazy-loads pdf.js + ink canvas
  // engine so startup bundle stays lean.
  defaultNoteViewRegistry.registerNoteView({
    id: 'ink-notebook',
    label: 'Notebook',
    priority: 26,
    fullBleed: true,
    ownsStatusBarLeft: true,
    match: {
      kind: 'extension',
      extensions: INK_NOTEBOOK_EXTENSIONS,
    },
    formatVersion: {
      formatId: INK_NOTEBOOK_FORMAT_ID,
      frontmatterKey: INK_NOTEBOOK_FRONTMATTER_KEY,
      supportedVersion: INK_NOTEBOOK_SUPPORTED_VERSION,
    },
    loader: () => import('../components/InkNotebookView.js'),
  });

  // PA-211: Dashboards (`pa-dashboard: "1.0"`, `pa-dashboard-min: "1.0"`).
  // PocketAgent-defined format — uses two-version compatibility gate via `formatVersion`.
  defaultNoteViewRegistry.registerNoteView({
    id: 'dashboard',
    label: 'Dashboard',
    priority: 22,
    match: {
      kind: 'frontmatter',
      key: DASHBOARD_FRONTMATTER_KEY,
      matchValue: (prop) => {
        if (prop.value.kind === 'null') return false;
        if (prop.value.kind === 'boolean') return prop.value.value;
        if (prop.value.kind === 'string') return prop.value.value.trim().length > 0;
        return true;
      },
    },
    formatVersion: {
      formatId: DASHBOARD_FORMAT_ID,
      frontmatterKey: DASHBOARD_FRONTMATTER_KEY,
      supportedVersion: DASHBOARD_SUPPORTED_VERSION,
    },
    loader: () => import('../components/DashboardView.js'),
  });

  // PA-211: Native Obsidian Tasks plugin fenced block (`tasks`) in ordinary notes.
  // Borrowed plugin format — intentionally omits `formatVersion`.
  defaultNoteViewRegistry.registerBlockView({
    id: 'tasks-block',
    label: 'Tasks',
    match: {
      kind: 'fenced-block',
      languages: [TASKS_FENCE_LANGUAGE],
    },
    loader: () => import('../components/TasksBlockView.js'),
  });

  // PA-211: PocketAgent fenced widget block (`pa-widget`) in ordinary notes.
  // PocketAgent-defined format — uses two-version compatibility gate via `formatVersion`.
  defaultNoteViewRegistry.registerBlockView({
    id: 'pa-widget-block',
    label: 'Widget',
    match: {
      kind: 'fenced-block',
      languages: [WIDGET_FENCE_LANGUAGE],
    },
    formatVersion: {
      formatId: WIDGET_FORMAT_ID,
      supportedVersion: WIDGET_SUPPORTED_VERSION,
    },
    loader: () => import('../components/PaWidgetBlockView.js'),
  });
}

// Auto-register on module load.
registerBuiltInNoteViews();
