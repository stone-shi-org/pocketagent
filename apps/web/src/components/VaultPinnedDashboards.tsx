import { useMemo, useState } from 'react';
import {
  normalizeVaultDashboardsConfig,
  type VaultConfigResponse,
  type VaultIconsResponse,
  type VaultPinnedDashboard,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { emitVaultTreeChanged } from '../notes/vault-sidebar-bus.js';
import { baseNameOf, stripMarkdownExtension } from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';
import { MenuItem, MenuSeparator } from './MenuItem.js';
import {
  PortalContextMenu,
  positionFromContextMenuEvent,
  positionFromTriggerElement,
  type ContextMenuPosition,
} from './PortalContextMenu.js';
import { VaultIcon } from './VaultIcon.js';
import {
  VaultIconPickerDialog,
  type VaultIconPickerTarget,
} from './VaultIconPickerDialog.js';

export interface VaultPinnedDashboardsProps {
  vaultId: string;
  vaultConfig: VaultConfigResponse | null;
  iconsData: VaultIconsResponse | null;
  selectedPath: string | null;
  phone?: boolean;
  onSelectDashboard: (path: string) => void;
  onVaultConfigUpdated?: (next: VaultConfigResponse) => void;
  onRefreshIcons?: () => Promise<unknown>;
  onApiError?: (err: unknown) => void;
}

/**
 * PA-211 (Notes v2 9): Renders pinned dashboards from `vault.json` above the
 * vault file tree (alongside Calendar) as virtual items with Story 3 icons,
 * landing-page badge, and context menu (Change icon, Set/Unset landing page,
 * Reorder, Unpin without deleting the note).
 */
export function VaultPinnedDashboards({
  vaultId,
  vaultConfig,
  iconsData,
  selectedPath,
  phone = false,
  onSelectDashboard,
  onVaultConfigUpdated,
  onRefreshIcons,
  onApiError,
}: VaultPinnedDashboardsProps): JSX.Element | null {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [openMenu, setOpenMenu] = useState<{
    entry: VaultPinnedDashboard;
    index: number;
    pos: ContextMenuPosition;
  } | null>(null);
  const [iconTarget, setIconTarget] = useState<{
    entry: VaultPinnedDashboard;
    picker: VaultIconPickerTarget;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const { pinned, landingPage } = useMemo(
    () => normalizeVaultDashboardsConfig(vaultConfig?.config.dashboards),
    [vaultConfig],
  );

  const readOnly = Boolean(
    vaultConfig?.readOnly || vaultConfig?.readOnlySections.includes('dashboards'),
  );

  if (pinned.length === 0) return null;

  const patchDashboards = async (
    nextPinned: VaultPinnedDashboard[],
    nextLandingPage: boolean,
  ): Promise<void> => {
    if (busy || readOnly) return;
    setBusy(true);
    try {
      const baseVersion = vaultConfig ? vaultConfig.version : (await api.getVaultConfig(vaultId)).version;
      const updated = await api.patchVaultConfig(vaultId, {
        baseVersion,
        patch: {
          dashboards: {
            pinned: nextPinned,
            landingPage: nextPinned.length > 0 ? nextLandingPage : false,
          },
        },
      });
      onVaultConfigUpdated?.(updated);
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const fresh = await api.getVaultConfig(vaultId);
          onVaultConfigUpdated?.(fresh);
          emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
        } catch {
          // Non-fatal reload error; surface the original 409 below.
        }
      }
      if (err instanceof ApiError || err instanceof Error) {
        onApiError?.(err);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUnpin = async (targetPath: string): Promise<void> => {
    setOpenMenu(null);
    const removingLandingTarget = landingPage && pinned[0]?.path === targetPath;
    const nextPinned = pinned.filter((p) => p.path !== targetPath);
    const nextLanding = removingLandingTarget || nextPinned.length === 0 ? false : landingPage;
    await patchDashboards(nextPinned, nextLanding);
  };

  const handleSetLanding = async (index: number, enable: boolean): Promise<void> => {
    setOpenMenu(null);
    if (!enable) {
      await patchDashboards(pinned, false);
      return;
    }
    const target = pinned[index];
    if (!target) return;
    const nextPinned = [target, ...pinned.filter((_, i) => i !== index)];
    await patchDashboards(nextPinned, true);
  };

  const handleMove = async (fromIdx: number, toIdx: number): Promise<void> => {
    setOpenMenu(null);
    if (toIdx < 0 || toIdx >= pinned.length || fromIdx === toIdx) return;
    const nextPinned = [...pinned];
    const [moved] = nextPinned.splice(fromIdx, 1);
    nextPinned.splice(toIdx, 0, moved!);
    await patchDashboards(nextPinned, landingPage);
  };

  const handleOpenIconPicker = (entry: VaultPinnedDashboard): void => {
    setOpenMenu(null);
    const label = stripMarkdownExtension(baseNameOf(entry.path));
    const currentIcon = entry.icon
      ? {
          icon: entry.icon,
          color: entry.color ?? null,
          source: 'vault_config' as const,
          kind: 'lucide' as const,
          pack: null,
        }
      : (iconsData?.icons[entry.path] ?? null);
    setIconTarget({
      entry,
      picker: {
        path: entry.path,
        label,
        isDir: false,
        currentIcon,
      },
    });
  };

  const handleApplyIcon = async (icon: string | null, color: string | null): Promise<void> => {
    if (!iconTarget) return;
    const nextPinned = pinned.map((item) => {
      if (item.path !== iconTarget.entry.path) return item;
      return {
        path: item.path,
        ...(icon ? { icon } : {}),
        ...(icon && color ? { color } : {}),
      };
    });
    await patchDashboards(nextPinned, landingPage);
    if (onRefreshIcons) await onRefreshIcons();
  };

  return (
    <div className="vault-pinned-dashboards" data-pinned-dashboards="true">
      {pinned.map((entry, idx) => {
        const label = stripMarkdownExtension(baseNameOf(entry.path)) || entry.path;
        const isActive = selectedPath === entry.path;
        const isHome = idx === 0 && landingPage;
        const noteIcon = entry.icon ? null : (iconsData?.icons[entry.path] ?? null);

        return (
          <div
            key={entry.path}
            className={`vault-virtual-entry-row${phone ? ' phone' : ''}${isActive ? ' active' : ''}`}
            data-pinned-dashboard-path={entry.path}
            onContextMenu={(e) => {
              e.preventDefault();
              setOpenMenu({
                entry,
                index: idx,
                pos: positionFromContextMenuEvent(e, 220, 180),
              });
            }}
          >
            <button
              type="button"
              className={`vault-virtual-entry${phone ? ' phone' : ''}${isActive ? ' active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectDashboard(entry.path)}
              title={entry.path}
            >
              <VaultIcon
                icon={noteIcon}
                iconId={entry.icon ?? null}
                color={entry.color ?? null}
                svgs={iconsData?.svgs}
                fallback="dashboard"
                size={phone ? 15 : 14}
                className="vault-virtual-entry-icon"
              />
              <span className="vault-virtual-entry-label">{label}</span>
              {isHome && (
                <span className="vault-virtual-entry-badge" title="Vault landing page">
                  Home
                </span>
              )}
            </button>

            {!readOnly && (
              <button
                type="button"
                className="vault-virtual-entry-more"
                aria-label={`Dashboard options for ${label}`}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenMenu({
                    entry,
                    index: idx,
                    pos: positionFromTriggerElement(e.currentTarget, 220, 180),
                  });
                }}
              >
                <Icon name="ellipsis" size={13} />
              </button>
            )}
          </div>
        );
      })}

      {openMenu && (
        <PortalContextMenu
          pos={openMenu.pos}
          onClose={() => setOpenMenu(null)}
          ariaLabel={`Dashboard options for ${openMenu.entry.path}`}
        >
          <MenuItem
            label="Change icon…"
            onClick={() => handleOpenIconPicker(openMenu.entry)}
          />
          <MenuItem
            label={
              openMenu.index === 0 && landingPage
                ? 'Unset as landing page'
                : 'Set as landing page'
            }
            onClick={() =>
              void handleSetLanding(openMenu.index, !(openMenu.index === 0 && landingPage))
            }
          />
          {pinned.length > 1 && (
            <>
              <MenuSeparator />
              <MenuItem
                label="Move up"
                disabled={openMenu.index === 0}
                onClick={() => void handleMove(openMenu.index, openMenu.index - 1)}
              />
              <MenuItem
                label="Move down"
                disabled={openMenu.index >= pinned.length - 1}
                onClick={() => void handleMove(openMenu.index, openMenu.index + 1)}
              />
            </>
          )}
          <MenuSeparator />
          <MenuItem
            label="Unpin (keep note)"
            onClick={() => void handleUnpin(openMenu.entry.path)}
          />
        </PortalContextMenu>
      )}

      {iconTarget && (
        <VaultIconPickerDialog
          vaultId={vaultId}
          target={iconTarget.picker}
          iconsData={iconsData}
          onSelect={handleApplyIcon}
          onCustomIconsChanged={
            onRefreshIcons
              ? async () => {
                  await onRefreshIcons();
                }
              : undefined
          }
          onClose={() => setIconTarget(null)}
        />
      )}
    </div>
  );
}
