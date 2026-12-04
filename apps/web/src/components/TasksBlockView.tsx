import type { BlockViewComponentProps } from '../notes/view-registry.js';
import { TasksWidgetBody } from './DashboardWidgets.js';

/**
 * PA-211 (Notes v2 9): Registered fenced-block view for ` ```tasks ` blocks
 * inside ordinary Markdown notes, reusing `TasksWidgetBody` (interactive check
 * off + "New task" button, Obsidian Tasks query language).
 */
export default function TasksBlockView({
  vaultId,
  source,
  onNavigateNote,
}: BlockViewComponentProps): JSX.Element {
  return (
    <div className="pa-standalone-block-card" data-standalone-block="tasks">
      <div className="pa-standalone-block-head">
        <span className="pa-standalone-block-title">Tasks</span>
      </div>
      <div className="pa-standalone-block-body">
        <TasksWidgetBody
          vaultId={vaultId}
          query={source}
          showNewTask
          onNavigateNote={onNavigateNote}
        />
      </div>
    </div>
  );
}
