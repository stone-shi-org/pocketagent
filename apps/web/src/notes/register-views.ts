import {
  CALENDAR_VIRTUAL_PATH,
  CANVAS_EXTENSIONS,
  EXCALIDRAW_EXTENSIONS,
  EXCALIDRAW_FRONTMATTER_KEY,
  KANBAN_FRONTMATTER_KEY,
  MINDMAP_FENCE_LANGUAGES,
  MINDMAP_FRONTMATTER_KEY,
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
    virtualPath: CALENDAR_VIRTUAL_PATH,
    loader: () => import('../components/CalendarView.js'),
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
}

// Auto-register on module load.
registerBuiltInNoteViews();
