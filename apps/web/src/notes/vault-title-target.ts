import { normalizeVaultDashboardsConfig } from '@pocketagent/protocol';

/**
 * PA-219: Resolves which note path (or `undefined` for vault root) should open
 * when a user clicks a Note vault title in the sidebar or floating panel:
 * 1. First pinned dashboard when `dashboards.landingPage` is enabled.
 * 2. Currently open note path in the vault tab (if any).
 * 3. First pinned dashboard (even if `landingPage` is disabled).
 * 4. Last opened note path persisted for that vault.
 * 5. `undefined` (vault root).
 */
export function resolveVaultTitleNotePath(opts: {
  rawDashboards?: unknown;
  openedNotePath?: string | null;
  lastOpenedNotePath?: string | null;
}): string | undefined {
  const { pinned, landingPage } = normalizeVaultDashboardsConfig(opts.rawDashboards);
  const firstPinned = pinned[0]?.path;

  if (landingPage && firstPinned) {
    return firstPinned;
  }
  if (opts.openedNotePath) {
    return opts.openedNotePath;
  }
  if (firstPinned) {
    return firstPinned;
  }
  if (opts.lastOpenedNotePath) {
    return opts.lastOpenedNotePath;
  }
  return undefined;
}
