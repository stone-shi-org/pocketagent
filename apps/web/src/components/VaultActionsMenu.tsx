import type { DocWorkspaceIndexMode, NoteVaultInfo } from '@pocketagent/protocol';
import { MenuItem, MenuSeparator } from './MenuItem.js';

export interface VaultActionsMenuProps {
  vault: Pick<
    NoteVaultInfo,
    'path' | 'isGitRepo' | 'autoApproveEdits' | 'versionStoreAvailable' | 'indexMode'
  >;
  syncPaused: boolean;
  togglingAutoApprove: boolean;
  onClose: () => void;
  onNewCodingChat: () => void;
  onNewPocketChat: () => void;
  onOpenFullComposer: () => void;
  onToggleAutoApprove: () => void;
  onOpenSearchIndex: () => void;
  onSyncNow: () => void;
  onTogglePauseSync: () => void;
  onOpenCreateWorktree: () => void;
  onRefreshTree: () => void;
}

export function formatSearchIndexMenuValue(mode: DocWorkspaceIndexMode): string {
  if (mode === 'embeddings') return 'Embeddings';
  if (mode === 'off') return 'Off';
  return 'Keyword';
}

/**
 * PA-204 (Notes v2): Overflow `...` actions menu for `NotesVaultPage`.
 *
 * Uses single-line `MenuItem` rows (short label left, dim current value right)
 * grouped by `MenuSeparator` dividers: chat actions, vault settings, git sync
 * actions, and file tree actions.
 */
export function VaultActionsMenu({
  vault,
  syncPaused,
  togglingAutoApprove,
  onClose,
  onNewCodingChat,
  onNewPocketChat,
  onOpenFullComposer,
  onToggleAutoApprove,
  onOpenSearchIndex,
  onSyncNow,
  onTogglePauseSync,
  onOpenCreateWorktree,
  onRefreshTree,
}: VaultActionsMenuProps): JSX.Element {
  const autoApproveOn = Boolean(vault.autoApproveEdits && vault.versionStoreAvailable);

  return (
    <div className="menu project-menu notes-actions-menu" role="menu" aria-label="Vault actions">
      <MenuItem
        label="New coding chat"
        onClick={() => {
          onClose();
          onNewCodingChat();
        }}
      />
      <MenuItem
        label="New Pocket Agent chat"
        onClick={() => {
          onClose();
          onNewPocketChat();
        }}
      />
      <MenuItem
        label="Full-page composer…"
        onClick={() => {
          onClose();
          onOpenFullComposer();
        }}
      />

      <MenuSeparator />

      <MenuItem
        label="Auto-approve edits"
        value={autoApproveOn ? 'On' : 'Off'}
        disabled={!vault.versionStoreAvailable || togglingAutoApprove}
        title="Auto-approve Pocket Agent edits to this vault"
        onClick={onToggleAutoApprove}
      />
      <MenuItem
        label="Search index"
        value={formatSearchIndexMenuValue(vault.indexMode)}
        onClick={() => {
          onClose();
          onOpenSearchIndex();
        }}
      />

      {vault.isGitRepo && (
        <>
          <MenuSeparator />

          <MenuItem
            label="Sync now"
            onClick={() => {
              onClose();
              onSyncNow();
            }}
          />
          <MenuItem
            label={syncPaused ? 'Resume sync' : 'Pause sync'}
            onClick={() => {
              onClose();
              onTogglePauseSync();
            }}
          />
          <MenuItem
            label="Reorganize in worktree…"
            onClick={() => {
              onClose();
              onOpenCreateWorktree();
            }}
          />
        </>
      )}

      <MenuSeparator />

      <MenuItem
        label="Refresh file tree"
        onClick={() => {
          onClose();
          onRefreshTree();
        }}
      />
    </div>
  );
}
