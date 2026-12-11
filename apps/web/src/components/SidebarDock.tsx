import { Icon } from './Icon.js';

export interface SidebarDockProps {
  /** Number of active/running items in the collapsed sidebar scope. */
  runningCount: number;
  /** Restores the floating compact sidebar panel. */
  onRestore: () => void;
}

function sidebarDockLabel(runningCount: number): string {
  return runningCount > 0
    ? `Restore sidebar panel (${runningCount} running)`
    : 'Restore sidebar panel';
}

/**
 * Docked tile rendered inside `HostRail` (Hub / multi-host desktop) when the
 * collapsed left sidebar's floating panel is minimized. Mirrors
 * `AgentLiveDockTile` so both minimized floating panels dock to the same rail
 * region above the host divider.
 */
export function SidebarDockTile({
  runningCount,
  onRestore,
}: SidebarDockProps): JSX.Element {
  const label = sidebarDockLabel(runningCount);
  return (
    <button
      type="button"
      className={`host-tile sidebar-dock-tile${runningCount > 0 ? ' has-running' : ''}`}
      onClick={onRestore}
      aria-label={label}
      title={label}
      data-sidebar-dock="rail"
    >
      <Icon name="dock-left" size={18} />
      <span className="host-tile-label">Sidebar</span>
      {runningCount > 0 && (
        <span className="host-tile-count" aria-hidden="true">
          {runningCount}
        </span>
      )}
    </button>
  );
}

/**
 * Compact button rendered at the top-left of the desktop `TabBar` (or the
 * standalone top bar fallback when no tabs are open) in single-host standalone
 * mode when the collapsed left sidebar's floating panel is minimized.
 */
export function SidebarDockButton({
  runningCount,
  onRestore,
}: SidebarDockProps): JSX.Element {
  const label = sidebarDockLabel(runningCount);
  return (
    <button
      type="button"
      className={`sidebar-dock-btn${runningCount > 0 ? ' has-running' : ''}`}
      onClick={onRestore}
      aria-label={label}
      title={label}
      data-sidebar-dock="topbar"
    >
      <Icon name="dock-left" size={15} />
      {runningCount > 0 && (
        <span className="sidebar-dock-btn-count" aria-hidden="true">
          {runningCount}
        </span>
      )}
    </button>
  );
}
