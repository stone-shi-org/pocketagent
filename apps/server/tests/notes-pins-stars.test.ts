import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  NoteRenameResponse,
  NoteVaultListResponse,
  NoteVaultTreeResponse,
} from '@pocketagent/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPinnedNotesInVault, readStarredNotesInVault, setNoteStarred } from '../src/chats/pins.js';
import { MIGRATIONS, openDatabase } from '../src/db/index.js';
import { createTestApp, type TestApp } from './helpers.js';

describe('Notes pin and star support', () => {
  let t: TestApp;
  let vaultId: string;
  let vaultPath: string;

  beforeEach(async () => {
    t = await createTestApp();
    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: { cookie: t.cookie },
      payload: {
        mode: 'new',
        name: 'Test Vault',
        parentDir: t.projectDir,
        folderName: 'notes-vault',
      },
    });
    expect(createRes.statusCode).toBe(201);
    vaultId = createRes.json().id as string;
    vaultPath = createRes.json().path as string;
    fs.mkdirSync(path.join(vaultPath, 'Topics', 'Nested'), { recursive: true });
    fs.writeFileSync(path.join(vaultPath, 'Root.md'), '# Root\n');
    fs.writeFileSync(path.join(vaultPath, 'Topics', 'Alpha.md'), '# Alpha\n');
    fs.writeFileSync(path.join(vaultPath, 'Topics', 'Nested', 'Beta.md'), '# Beta\n');
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const headers = () => ({ cookie: t.cookie });

  async function fetchTree(): Promise<NoteVaultTreeResponse> {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/tree`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    return res.json<NoteVaultTreeResponse>();
  }

  async function fetchVaults(): Promise<NoteVaultListResponse> {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/notes/vaults',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    return res.json<NoteVaultListResponse>();
  }

  it('pins and stars notes, surfaces them on tree and vault list, and rejects directories', async () => {
    // Reject pinning/starring a folder
    const pinDir = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/pin`,
      headers: headers(),
      payload: { path: 'Topics', pinned: true },
    });
    expect(pinDir.statusCode).toBe(400);

    const starDir = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Topics', starred: true },
    });
    expect(starDir.statusCode).toBe(400);

    // Pin Root.md and star Topics/Alpha.md + Root.md
    const pinRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/pin`,
      headers: headers(),
      payload: { path: 'Root.md', pinned: true },
    });
    expect(pinRes.statusCode).toBe(200);
    expect(pinRes.json()).toEqual({ ok: true, path: 'Root.md', pinned: true });

    const starRes1 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Topics/Alpha.md', starred: true },
    });
    expect(starRes1.statusCode).toBe(200);
    expect(starRes1.json()).toEqual({ ok: true, path: 'Topics/Alpha.md', starred: true });

    const starRes2 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Root.md', starred: true },
    });
    expect(starRes2.statusCode).toBe(200);

    const tree = await fetchTree();
    expect(tree.vault.pinnedNoteCount).toBe(1);
    const rootEntry = tree.entries.find((e) => e.path === 'Root.md');
    const alphaEntry = tree.entries.find((e) => e.path === 'Topics/Alpha.md');
    const betaEntry = tree.entries.find((e) => e.path === 'Topics/Nested/Beta.md');
    expect(rootEntry?.pinned).toBe(true);
    expect(rootEntry?.starred).toBe(true);
    expect(alphaEntry?.pinned).toBeUndefined();
    expect(alphaEntry?.starred).toBe(true);
    expect(betaEntry?.pinned).toBeUndefined();
    expect(betaEntry?.starred).toBeUndefined();

    const list = await fetchVaults();
    expect(list.vaults.find((v) => v.id === vaultId)?.pinnedNoteCount).toBe(1);

    // Unpin & unstar
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/pin`,
      headers: headers(),
      payload: { path: 'Root.md', pinned: false },
    });
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Root.md', starred: false },
    });

    const treeAfter = await fetchTree();
    expect(treeAfter.vault.pinnedNoteCount).toBeUndefined();
    expect(treeAfter.entries.find((e) => e.path === 'Root.md')?.pinned).toBeUndefined();
    expect(treeAfter.entries.find((e) => e.path === 'Root.md')?.starred).toBeUndefined();
    expect(treeAfter.entries.find((e) => e.path === 'Topics/Alpha.md')?.starred).toBe(true);
  });

  it('blocks folder and vault deletion while a pinned note exists inside, and allows explicit note delete', async () => {
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/pin`,
      headers: headers(),
      payload: { path: 'Topics/Nested/Beta.md', pinned: true },
    });
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Topics/Nested/Beta.md', starred: true },
    });

    // Deleting parent folder or ancestor folder is refused with 409 folder_has_pinned
    const delNested = await t.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${encodeURIComponent(vaultId)}/files?path=${encodeURIComponent('Topics/Nested')}`,
      headers: headers(),
    });
    expect(delNested.statusCode).toBe(409);
    expect(delNested.json().error.code).toBe('folder_has_pinned');

    const delTopics = await t.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${encodeURIComponent(vaultId)}/files?path=${encodeURIComponent('Topics')}`,
      headers: headers(),
    });
    expect(delTopics.statusCode).toBe(409);
    expect(delTopics.json().error.code).toBe('folder_has_pinned');

    // Removing the vault is refused with 409 vault_has_pinned
    const delVault = await t.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}`,
      headers: headers(),
    });
    expect(delVault.statusCode).toBe(409);
    expect(delVault.json().error.code).toBe('vault_has_pinned');

    // Explicitly deleting the pinned note itself succeeds and clears its pin & star
    const delFile = await t.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${encodeURIComponent(vaultId)}/files?path=${encodeURIComponent('Topics/Nested/Beta.md')}`,
      headers: headers(),
    });
    expect(delFile.statusCode).toBe(200);

    const treeAfter = await fetchTree();
    expect(treeAfter.vault.pinnedNoteCount).toBeUndefined();

    // Now parent folder and vault can be deleted cleanly
    const delTopicsAfter = await t.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${encodeURIComponent(vaultId)}/files?path=${encodeURIComponent('Topics')}`,
      headers: headers(),
    });
    expect(delTopicsAfter.statusCode).toBe(200);

    const delVaultAfter = await t.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}`,
      headers: headers(),
    });
    expect(delVaultAfter.statusCode).toBe(204);
  });

  it('remaps pinned and starred note paths across file rename, folder rename, and undo', async () => {
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/pin`,
      headers: headers(),
      payload: { path: 'Topics/Nested/Beta.md', pinned: true },
    });
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/star`,
      headers: headers(),
      payload: { path: 'Topics/Nested/Beta.md', starred: true },
    });

    // Rename parent folder via link-updating vault rename endpoint
    const renameRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/rename`,
      headers: headers(),
      payload: { fromPath: 'Topics', toPath: 'Areas', updateLinks: true },
    });
    expect(renameRes.statusCode).toBe(200);
    const renamed = renameRes.json<NoteRenameResponse>();

    const treeAfterRename = await fetchTree();
    const movedEntry = treeAfterRename.entries.find((e) => e.path === 'Areas/Nested/Beta.md');
    expect(movedEntry?.pinned).toBe(true);
    expect(movedEntry?.starred).toBe(true);
    expect(treeAfterRename.vault.pinnedNoteCount).toBe(1);

    // Undo the folder rename -> pin and star return to Topics/Nested/Beta.md
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/changes/${encodeURIComponent(renamed.changeId)}/undo`,
      headers: headers(),
      payload: { confirmConflicts: false },
    });
    expect(undoRes.statusCode).toBe(200);

    const treeAfterUndo = await fetchTree();
    const restoredEntry = treeAfterUndo.entries.find((e) => e.path === 'Topics/Nested/Beta.md');
    expect(restoredEntry?.pinned).toBe(true);
    expect(restoredEntry?.starred).toBe(true);
    expect(treeAfterUndo.vault.pinnedNoteCount).toBe(1);
  });

  it('repairs missing starred_notes and pinned_items tables on databases whose schema_version already passed the mid-array migration', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-starred-repair-'));
    const dbPath = path.join(tmpDir, 'pocketagent.db');
    try {
      // Seed a database that looks like an existing server upgraded from before
      // the mid-array `starred_notes` migration was inserted: schema_version is
      // already at MIGRATIONS.length, yet `starred_notes` / `pinned_items` are absent.
      const seed = openDatabase(dbPath);
      seed.exec('DROP TABLE starred_notes; DROP TABLE pinned_items;');
      seed.prepare('UPDATE schema_version SET version = ?').run(MIGRATIONS.length);
      seed.close();

      // Sanity check that the raw SQLite file really lacks both tables.
      const check = new Database(dbPath);
      const before = check
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('starred_notes', 'pinned_items')")
        .all();
      check.close();
      expect(before).toEqual([]);

      // Reopening through `openDatabase` must recreate both tables idempotently.
      const repaired = openDatabase(dbPath);
      try {
        expect([...readStarredNotesInVault(repaired, 'v1')]).toEqual([]);
        expect([...readPinnedNotesInVault(repaired, 'v1')]).toEqual([]);
        setNoteStarred(repaired, 'v1', 'Root.md', true);
        expect([...readStarredNotesInVault(repaired, 'v1')]).toEqual(['Root.md']);
      } finally {
        repaired.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
