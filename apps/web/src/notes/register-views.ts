import { KANBAN_FRONTMATTER_KEY } from '@pocketagent/protocol';
import { defaultNoteViewRegistry } from './view-registry.js';

/**
 * PA-206 (Notes v2 4): Registers built-in Notes v2 custom views into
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
}

// Auto-register on module load.
registerBuiltInNoteViews();
