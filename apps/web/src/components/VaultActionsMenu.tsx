import type { DocWorkspaceIndexMode, NoteVaultInfo } from '@pocketagent/protocol';
import { MenuItem, MenuSeparator } from './MenuItem.js';

export interface VaultActionsMenuProps {
  vault: Pick<
    NoteVaultInfo,
    'path' | 'isGitRepo' | 'autoApproveEdits' | 'versionStoreAvailable' | 'indexMode'
  >;
  syncPaused: boolean;
  togglingAutoApprove: boolean;
  /** PA-255: In breakout mode, omit all AI/chat/non-notes actions. */
  breakout?: boolean;
  onOpenInFullApp?: () => void;
  /** PA-255: Optional phone/menu entry to enter breakout mode from the note actions menu. */
  onOpenBreakout?: () => void;
  onClose: () => void;
  onNewCodingChat: () => void;
  onNewPocketChat: () => void;
  onOpenFullComposer: () => void;
  onToggleAutoApprove: () => void;
  onOpenSearchIndex: () => void;
  onOpenVaultSettings?: () => void;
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
  breakout = false,
  onOpenInFullApp,
  onOpenBreakout,
  onClose,
  onNewCodingChat,
  onNewPocketChat,
  onOpenFullComposer,
  onToggleAutoApprove,
  onOpenSearchIndex,
  onOpenVaultSettings,
  onSyncNow,
  onTogglePauseSync,
  onOpenCreateWorktree,
  onRefreshTree,
}: VaultActionsMenuProps): JSX.Element {
  const autoApproveOn = Boolean(vault.autoApproveEdits && vault.versionStoreAvailable);

  if (breakout) {
    return (
      <div className="menu project-menu notes-actions-menu" role="menu" aria-label="Vault actions">
        {vault.isGitRepo && (
          <>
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
            <MenuSeparator />
          </>
        )}

        <MenuItem
          label="Refresh file tree"
          onClick={() => {
            onClose();
            onRefreshTree();
          }}
        />

        {onOpenInFullApp && (
          <>
            <MenuSeparator />
            <MenuItem
              label="Open in full app"
              onClick={() => {
                onClose();
                onOpenInFullApp();
              }}
            />
          </>
        )}
      </div>
    );
  }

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
      {onOpenVaultSettings && (
        <MenuItem
          label="Vault settings…"
          onClick={() => {
            onClose();
            onOpenVaultSettings();
          }}
        />
      )}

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
      {onOpenBreakout && (
        <MenuItem
          label="Open in breakout"
          onClick={() => {
            onClose();
            onOpenBreakout();
          }}
        />
      )}
    </div>
  );
}
