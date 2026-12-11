import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordAttachmentRoot } from '../src/attachments/retention.js';
import { projectBrowserId } from '../src/browser/service.js';
import { deleteWorkspace, insertWorkspace, openDatabase, readWorkspaces } from '../src/db/index.js';
import { findWorktreeRoot, treeRootOf } from '../src/git/worktree-paths.js';
import { canonicalizePath, canonicalPathKey, isContained } from '../src/path-identity.js';
import { PlannerWorkspaceRegistry, type PlannerWorkspaceRow, type PlannerWorkspaceStore } from '../src/planner/workspaces.js';
import { PromptHistoryStore } from '../src/prompt-history/store.js';
import { RunQueue } from '../src/runs/queue.js';
import { WorkspaceRegistry } from '../src/workspaces/index.js';

describe('PA-270: canonical path identity (win32 / darwin / linux)', () => {
  it('canonicalizePath vs canonicalPathKey on win32 uses realpathSync.native, backslashes, upper-case drive letter, and no trailing separator', () => {
    const nativeRealpath = (p: string): string => {
      if (p.toLowerCase() === 'c:\\pa-test\\fs\\ws') {
        return 'c:\\PA-Test\\FS\\Ws';
      }
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };

    const opts = { platform: 'win32' as const, realpathSync: nativeRealpath };

    // Display path preserves native on-disk case, uppercases drive letter, converts slashes, drops trailing slash.
    expect(canonicalizePath('c:/pa-test/fs/ws/', opts)).toBe('C:\\PA-Test\\FS\\Ws');
    expect(canonicalizePath('C:\\PA-TEST\\FS\\WS\\sub\\', opts)).toBe('C:\\PA-Test\\FS\\Ws\\sub');

    // Comparison key folds case for all path segments while keeping the upper-case drive letter.
    expect(canonicalPathKey('c:/pa-test/fs/ws/', opts)).toBe('C:\\pa-test\\fs\\ws');
    expect(canonicalPathKey('C:\\PA-TEST\\FS\\WS', opts)).toBe('C:\\pa-test\\fs\\ws');

    // Graceful fallback when no ancestor exists on disk.
    expect(canonicalPathKey('d:/Uncreated/Dir/File/', { platform: 'win32' })).toBe('D:\\uncreated\\dir\\file');
    expect(canonicalizePath('d:/Uncreated/Dir/', { platform: 'win32' })).toBe('D:\\Uncreated\\Dir');

    // Drive root retains its required trailing backslash.
    expect(canonicalPathKey('c:/', { platform: 'win32' })).toBe('C:\\');
    expect(canonicalizePath('c:/', { platform: 'win32' })).toBe('C:\\');
  });

  it('unifies darwin case-insensitivity (PA-126) and leaves POSIX/linux case-sensitive', () => {
    expect(canonicalPathKey('/Users/Alice/MyProject/', { platform: 'darwin' })).toBe('/users/alice/myproject');
    expect(canonicalPathKey('/Users/Alice/MyProject/', { platform: 'linux' })).toBe('/Users/Alice/MyProject');
    expect(canonicalPathKey('/Users/Alice/myproject/', { platform: 'linux' })).not.toBe(
      canonicalPathKey('/Users/Alice/MyProject/', { platform: 'linux' }),
    );
  });

  it('normalizes containment checks across win32/darwin while failing closed on UNC and \\\\?\\ paths', () => {
    expect(isContained('C:\\Src\\Repo', 'c:/src/repo/apps/server', 'win32')).toBe(true);
    expect(isContained('C:\\Src\\Repo', 'C:\\Src\\RepoEvil', 'win32')).toBe(false);
    expect(isContained('C:\\Src\\Repo', '\\\\?\\C:\\Src\\Repo\\sub', 'win32')).toBe(false);
    expect(isContained('C:\\Src\\Repo', '\\\\server\\share\\sub', 'win32')).toBe(false);

    expect(isContained('/Users/Alice/Repo', '/users/alice/repo/sub', 'darwin')).toBe(true);
    expect(isContained('/home/alice/Repo', '/home/alice/repo/sub', 'linux')).toBe(false);
  });

  it('normalizes git forward-slash worktree paths and differently-cased cwds in treeRootOf and RunQueue', () => {
    const winOpts = { platform: 'win32' as const };
    expect(findWorktreeRoot('C:/src/pocketagent/.worktrees/epic-264/apps/server', 'win32')).toBe(
      'C:\\src\\pocketagent\\.worktrees\\epic-264',
    );
    expect(treeRootOf('C:/src/pocketagent/.worktrees/epic-264/apps/server', winOpts)).toBe(
      treeRootOf('c:\\SRC\\PocketAgent\\.worktrees\\EPIC-264\\', winOpts),
    );

    const busy = ['c:/Src/PocketAgent/.worktrees/feat/apps/server'];
    const queue = new RunQueue({
      busyTreeRoots: () => busy,
      platform: 'win32',
    });
    expect(queue.tryAcquire('C:\\SRC\\pocketagent\\.worktrees\\FEAT', 'run-1').granted).toBe(false);
    expect(queue.tryAcquire('C:\\SRC\\pocketagent', 'run-2').granted).toBe(true);
    expect(queue.tryAcquire('c:/src/pocketagent/', 'run-3').granted).toBe(false);
  });

  it('produces identical browser scope ids for differently-cased/slashed win32 roots', () => {
    const a = projectBrowserId('c:/PA-TEST/FS/WS/', { platform: 'win32' });
    const b = projectBrowserId('C:\\pa-test\\fs\\ws', { platform: 'win32' });
    expect(a).toBe(b);
    expect(a).toMatch(/^project-[0-9a-f]{16}$/);
  });

  it('deduplicates workspace rows, attachment_roots, and prompt_history scopes on win32', () => {
    const db = openDatabase(':memory:');
    try {
      // workspaces table
      insertWorkspace(db, 'c:/Src/MyRepo/', 'win32');
      insertWorkspace(db, 'C:\\SRC\\myrepo', 'win32');
      expect(readWorkspaces(db)).toEqual(['C:\\Src\\MyRepo']);
      expect(deleteWorkspace(db, 'c:\\src\\myrepo\\', 'win32')).toBe(true);
      expect(readWorkspaces(db)).toEqual([]);

      // attachment_roots table
      recordAttachmentRoot(db, 'c:/Src/MyRepo/', 100, { platform: 'win32' });
      recordAttachmentRoot(db, 'C:\\SRC\\MYREPO', 200, { platform: 'win32' });
      const attRows = db.prepare('SELECT root, last_landed_at FROM attachment_roots').all() as Array<{
        root: string;
        last_landed_at: number;
      }>;
      expect(attRows).toEqual([{ root: 'C:\\src\\myrepo', last_landed_at: 200 }]);

      // prompt_history scopes
      const history = new PromptHistoryStore(db, 100, { platform: 'win32' });
      history.record('code:C:\\Src\\MyRepo', 'first prompt', 1000);
      history.record('code:c:/src/myrepo/', 'second prompt', 2000);
      expect(history.list('code:C:\\SRC\\MYREPO').map((e) => e.text)).toEqual([
        'second prompt',
        'first prompt',
      ]);
      expect(history.listScopes().scopes).toHaveLength(1);
      expect(history.clearScope('code:c:/src/myrepo')).toBe(2);
      expect(history.listScopes().totalCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it('deduplicates WorkspaceRegistry roots and PlannerWorkspaceRegistry paths by canonicalPathKey', async () => {
    const ws = new WorkspaceRegistry(['C:\\Src\\Repo'], undefined, {
      platform: 'win32',
      realpathSync: (p) => p,
    });
    expect(ws.hasRoot('c:/src/repo/')).toBe(true);
    expect(ws.remove('c:/src/repo/')).toBe(true);
    expect(ws.getRoots()).toEqual([]);

    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa270-pw-')));
    try {
      const subA = path.join(tmpRoot, 'agent-a');
      fs.mkdirSync(subA);
      const rows: PlannerWorkspaceRow[] = [
        {
          id: 'pw-1',
          name: 'Agent A',
          path: subA.toUpperCase(),
          isDefault: true,
          createdAt: 0,
          defaultModelId: null,
          memoryEnabled: true,
          lastConsolidatedAt: null,
          mcpEnabled: true,
          identityPrompt: null,
          liveProvider: 'pipeline',
          starterPrompts: null,
        },
      ];
      const store: PlannerWorkspaceStore = {
        list: () => rows,
        insert: (row) => void rows.push(row),
        delete: () => false,
        rename: () => undefined,
        setDefaultModelId: () => undefined,
        setPath: () => undefined,
        setMemoryEnabled: () => undefined,
        setMcpEnabled: () => undefined,
        setIdentityPrompt: () => undefined,
        setLiveProvider: () => undefined,
        setStarterPrompts: () => undefined,
        setLastConsolidatedAt: () => undefined,
        isSeeded: () => true,
        markSeeded: () => undefined,
      };
      const reg = new PlannerWorkspaceRegistry(store, { platform: 'darwin' });
      await expect(reg.create(tmpRoot, 'Dup', { path: subA })).rejects.toThrow(
        /already uses this exact directory/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
