import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_VAULT_CONFIG_BYTES,
  VAULT_CONFIG_REL_PATH,
  type NotesSearchResponse,
  type NoteVaultConfigChangedEvent,
  type NoteVaultEvent,
  type NoteVaultInfo,
  type NoteVaultTreeResponse,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import { landAttachment, sessionLandingTarget } from '../src/attachments/index.js';
import { findPlannerTool, type PlannerToolDeps } from '../src/planner/tools.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-203 (Notes v2 Foundation): `.pocketagent-notes/vault.json` API, canonical
 * serializer, byte-for-byte unknown key preservation, real two-clone git merge,
 * `.pocketagent*` hiding/protection, O_NOFOLLOW/size-cap/malformed read-only,
 * three reader tiers, and `config_changed` vault SSE events.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Vault Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Vault Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function depsForVault(t: TestApp, vault: NoteVaultInfo): PlannerToolDeps {
  return {
    workspaces: t.context.workspaces,
    plannerWorkspaces: t.context.plannerWorkspaces,
    docWorkspaces: t.context.docWorkspaces,
    notesLinks: t.context.notesLinks,
    notesTasks: t.context.notesTasks,
    sessions: t.context.sessions,
    worktrees: t.context.worktrees,
    historyDeps: { sessions: t.context.sessions, conversations: t.context.conversations },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    workspaceId: t.context.plannerWorkspaces.getDefault()?.id ?? null,
    workspacePath: t.context.plannerWorkspaces.getDefault()?.path ?? t.tempDir,
    commandTimeoutSeconds: 30,
    webSearch: { enabled: false },
    urlFetch: { enabled: false },
    agents: t.context.agents,
    subagents: {
      spawn: async () => ({ status: 'error', message: 'unavailable' }),
      list: async () => [],
      getStatus: async () => ({ found: false }),
      cancel: async () => ({ ok: false, message: 'unavailable' }),
    },
    spawnDepth: 0,
    telegram: { enabled: false },
    db: t.context.db,
    config: t.context.config,
    customClaudeProviders: t.context.customClaudeProviders,
    telegramBots: t.context.telegramBots,
    webhooks: t.context.webhooks,
    cron: t.context.cron,
    docWorkspaceId: vault.id,
    docWorkspacePath: vault.path,
  };
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  deps: PlannerToolDeps,
): Promise<{ output: string; isError: boolean }> {
  const tool = findPlannerTool(name);
  if (!tool) throw new Error(`Tool ${name} not found`);
  const res = await tool.execute(deps, args);
  if (typeof res === 'string') return { output: res, isError: false };
  return { output: res.content, isError: Boolean(res.isError) };
}

interface SseClient {
  events: NoteVaultEvent[];
  waitFor: <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => void;
}

async function openVaultSse(baseUrl: string, cookie: string, vaultId: string): Promise<SseClient> {
  const ac = new AbortController();
  const events: NoteVaultEvent[] = [];
  const waiters: Array<() => void> = [];

  const notify = (): void => {
    for (const fn of [...waiters]) fn();
  };

  const response = await fetch(`${baseUrl}/api/notes/vaults/${encodeURIComponent(vaultId)}/events`, {
    method: 'GET',
    headers: { cookie, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  expect(response.status).toBe(200);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 2);
          if (frame.length > 0 && !frame.startsWith(':')) {
            const payload = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
            try {
              events.push(JSON.parse(payload) as NoteVaultEvent);
              notify();
            } catch {
              // ignore
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // closed
    }
  })();

  const waitFor = <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs = 5_000,
  ): Promise<T> => {
    const found = events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event (saw ${events.length} events)`));
      }, timeoutMs);
      const check = (): void => {
        const match = events.find(predicate);
        if (match) {
          clearTimeout(timer);
          const idx = waiters.indexOf(check);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(match);
        }
      };
      waiters.push(check);
    });
  };

  return {
    events,
    waitFor,
    close: () => ac.abort(),
  };
}

describe('Notes Vault Config (.pocketagent-notes/vault.json) (PA-203)', () => {
  let t: TestApp;
  let rootsDir: string;
  let tmpExtra: string;

  beforeEach(async () => {
    rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-vcfg-root-')));
    tmpExtra = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-vcfg-extra-')));
    t = await createTestApp(
      { workspaceRoots: [rootsDir] },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        enableDocWorkspaceWatchers: true,
        docWorkspaceWatcherOptions: { debounceMs: 40, maxWaitMs: 120 },
      },
    );
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(rootsDir, { recursive: true, force: true });
    fs.rmSync(tmpExtra, { recursive: true, force: true });
  });

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const post = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({
      method: 'PATCH',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  async function createVault(name: string, folderName?: string): Promise<NoteVaultInfo> {
    const res = await post('/api/notes/vaults', {
      mode: 'new',
      name,
      parentDir: rootsDir,
      ...(folderName ? { folderName } : {}),
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('GET returns defaults without creating files; PATCH writes canonical sorted JSON and rejects stale baseVersion with 409', async () => {
    const vault = await createVault('Config Basics', 'config-basics');
    const cfgPath = path.join(vault.path, VAULT_CONFIG_REL_PATH);

    const initialRes = await get(`/api/notes/vaults/${vault.id}/config`);
    expect(initialRes.statusCode).toBe(200);
    const initial = initialRes.json<VaultConfigResponse>();
    expect(initial.exists).toBe(false);
    expect(initial.version).toBeNull();
    expect(initial.tier).toBe('full');
    expect(initial.malformed).toBe(false);
    expect(initial.readOnly).toBe(false);
    expect(initial.config).toEqual({
      formatVersion: '1.0',
      minReaderVersion: '1.0',
      folderIcons: {},
      dashboards: {},
    });
    expect(fs.existsSync(path.dirname(cfgPath))).toBe(false);

    // Create via PATCH with baseVersion: null
    const createdRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: {
        folderIcons: {
          Projects: 'folder-git',
          Archive: 'archive',
        },
      },
    });
    expect(createdRes.statusCode).toBe(200);
    const created = createdRes.json<VaultConfigResponse>();
    expect(created.exists).toBe(true);
    expect(created.version).toMatch(/^[a-f0-9]{64}$/);
    expect(created.config.folderIcons).toEqual({ Archive: 'archive', Projects: 'folder-git' });

    // Verify exact canonical format: sorted keys, 2-space indent, one entry per line, trailing newline
    const diskText = fs.readFileSync(cfgPath, 'utf8');
    expect(diskText).toBe(
      [
        '{',
        '  "dashboards": {},',
        '  "folderIcons": {',
        '    "Archive": "archive",',
        '    "Projects": "folder-git"',
        '  },',
        '  "formatVersion": "1.0",',
        '  "minReaderVersion": "1.0"',
        '}',
        '',
      ].join('\n'),
    );

    // Stale baseVersion (null or wrong sha) fails with 409
    const staleNull = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: { folderIcons: { Inbox: 'inbox' } },
    });
    expect(staleNull.statusCode).toBe(409);
    expect(staleNull.json<{ error: { code: string; conflict: { currentVersion: string } } }>().error.code).toBe(
      'version_conflict',
    );
    expect(
      staleNull.json<{ error: { conflict: { currentVersion: string } } }>().error.conflict.currentVersion,
    ).toBe(created.version);

    // Keyed patch updates one key and deletes another while keeping untouched entries
    const updatedRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: created.version,
      patch: {
        folderIcons: {
          Archive: null,
          Inbox: 'inbox',
        },
      },
    });
    expect(updatedRes.statusCode).toBe(200);
    const updated = updatedRes.json<VaultConfigResponse>();
    expect(updated.config.folderIcons).toEqual({
      Inbox: 'inbox',
      Projects: 'folder-git',
    });
  });

  it('preserves unknown keys byte-for-byte outside the changed key across PATCHes (PA-203 AC)', async () => {
    const vault = await createVault('Unknown Keys', 'unknown-keys');
    const cfgPath = path.join(vault.path, VAULT_CONFIG_REL_PATH);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

    // Deliberately include non-canonical formatting (compact array, 1.0 float, unsorted sub-keys)
    // inside an unknown section written by a newer PocketAgent version (notice tier: 1.4 / min 1.0).
    const unknownSlice = '"futurePlugin": {"z": [1, 2, 3], "ratio": 1.0, "a": true}';
    const initialRaw = [
      '{',
      '  "dashboards": {},',
      '  "folderIcons": {',
      '    "Inbox": "inbox"',
      '  },',
      '  "formatVersion": "1.4",',
      `  ${unknownSlice},`,
      '  "minReaderVersion": "1.0"',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, initialRaw, 'utf8');

    const getRes = await get(`/api/notes/vaults/${vault.id}/config`);
    expect(getRes.statusCode).toBe(200);
    const loaded = getRes.json<VaultConfigResponse>();
    expect(loaded.tier).toBe('notice');
    expect(loaded.readOnly).toBe(false);

    const patchRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: loaded.version,
      patch: {
        folderIcons: {
          Projects: 'rocket',
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const afterRaw = fs.readFileSync(cfgPath, 'utf8');

    // Unknown key slice survived byte-for-byte, and formatVersion was NOT lowered from "1.4".
    expect(afterRaw).toContain(`  ${unknownSlice},`);
    expect(afterRaw).toContain('  "formatVersion": "1.4",');
    expect(afterRaw).toContain('  "minReaderVersion": "1.0"');

    // Verify every single byte outside the changed `folderIcons` value is identical!
    const beforePrefix = initialRaw.slice(0, initialRaw.indexOf('"folderIcons": ') + '"folderIcons": '.length);
    const beforeSuffix = initialRaw.slice(initialRaw.indexOf(',\n  "formatVersion"'));
    const afterPrefix = afterRaw.slice(0, afterRaw.indexOf('"folderIcons": ') + '"folderIcons": '.length);
    const afterSuffix = afterRaw.slice(afterRaw.indexOf(',\n  "formatVersion"'));
    expect(afterPrefix).toBe(beforePrefix);
    expect(afterSuffix).toBe(beforeSuffix);
  });

  it('merges vault.json cleanly in a real git repo when two clones each add a different folderIcons entry (PA-203 AC)', async () => {
    // 1. Seed a real bare remote with an initial vault + vault.json
    const bareRemote = path.join(tmpExtra, 'vault-remote.git');
    const seedDir = path.join(tmpExtra, 'seed');
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '-b', 'main']);

    fs.mkdirSync(seedDir, { recursive: true });
    git(seedDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(seedDir, 'README.md'), '# Shared Vault\n', 'utf8');
    fs.mkdirSync(path.join(seedDir, '.pocketagent-notes'), { recursive: true });
    fs.writeFileSync(
      path.join(seedDir, VAULT_CONFIG_REL_PATH),
      [
        '{',
        '  "dashboards": {},',
        '  "folderIcons": {',
        '    "Daily": "calendar",',
        '    "Inbox": "inbox",',
        '    "Notes": "book"',
        '  },',
        '  "formatVersion": "1.0",',
        '  "minReaderVersion": "1.0"',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    git(seedDir, ['add', '-A']);
    git(seedDir, ['commit', '-m', 'Initial vault with vault.json']);
    git(seedDir, ['remote', 'add', 'origin', bareRemote]);
    git(seedDir, ['push', '-u', 'origin', 'main']);

    // 2. Clone into two independent PocketAgent vaults (Clone A and Clone B)
    const cloneARes = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: bareRemote,
      parentDir: rootsDir,
      folderName: 'clone-a',
      name: 'Clone A',
    });
    expect(cloneARes.statusCode).toBe(201);
    const cloneA = cloneARes.json<NoteVaultInfo>();

    const cloneBRes = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: bareRemote,
      parentDir: rootsDir,
      folderName: 'clone-b',
      name: 'Clone B',
    });
    expect(cloneBRes.statusCode).toBe(201);
    const cloneB = cloneBRes.json<NoteVaultInfo>();

    // Also verify landing a session attachment (which writes `.pocketagent/.gitignore`)
    // does NOT ignore `.pocketagent-notes/vault.json` in git!
    landAttachment(
      sessionLandingTarget(cloneA.path),
      { kind: 'buffer', data: Buffer.from('attachment bytes') },
      () => 'note-ref.txt',
    );
    expect(fs.existsSync(path.join(cloneA.path, '.pocketagent', '.gitignore'))).toBe(true);
    let checkIgnored = false;
    try {
      git(cloneA.path, ['check-ignore', VAULT_CONFIG_REL_PATH]);
      checkIgnored = true;
    } catch {
      checkIgnored = false;
    }
    expect(checkIgnored).toBe(false);

    // 3. Clone A adds "Archive" (sorts before "Daily") via PATCH, commits, and pushes
    const cfgA = (await get(`/api/notes/vaults/${cloneA.id}/config`)).json<VaultConfigResponse>();
    const patchA = await patch(`/api/notes/vaults/${cloneA.id}/config`, {
      baseVersion: cfgA.version,
      patch: { folderIcons: { Archive: 'archive' } },
    });
    expect(patchA.statusCode).toBe(200);
    git(cloneA.path, ['add', VAULT_CONFIG_REL_PATH]);
    git(cloneA.path, ['commit', '-m', 'Clone A adds Archive icon']);
    git(cloneA.path, ['push', 'origin', 'main']);

    // 4. Clone B independently adds "Projects" (sorts after "Notes") via PATCH, commits, pulls (merges), and pushes!
    const cfgB = (await get(`/api/notes/vaults/${cloneB.id}/config`)).json<VaultConfigResponse>();
    const patchB = await patch(`/api/notes/vaults/${cloneB.id}/config`, {
      baseVersion: cfgB.version,
      patch: { folderIcons: { Projects: 'folder-git' } },
    });
    expect(patchB.statusCode).toBe(200);
    git(cloneB.path, ['add', VAULT_CONFIG_REL_PATH]);
    git(cloneB.path, ['commit', '-m', 'Clone B adds Projects icon']);

    // Real git pull (3-way merge) succeeds with ZERO conflict and pushes cleanly!
    git(cloneB.path, ['pull', '--no-rebase', 'origin', 'main']);
    git(cloneB.path, ['push', 'origin', 'main']);

    // Verify merged vault.json on disk & via GET API contains BOTH entries!
    const mergedCfg = (await get(`/api/notes/vaults/${cloneB.id}/config`)).json<VaultConfigResponse>();
    expect(mergedCfg.malformed).toBe(false);
    expect(mergedCfg.config.folderIcons).toEqual({
      Archive: 'archive',
      Daily: 'calendar',
      Inbox: 'inbox',
      Notes: 'book',
      Projects: 'folder-git',
    });
  });

  it('hides .pocketagent-notes/vault.json from tree, search, link index, task index, and agent file tools', async () => {
    const vault = await createVault('Hidden Config', 'hidden-config');
    fs.writeFileSync(path.join(vault.path, 'Visible.md'), '# Visible\n\n- [ ] Real task\n', 'utf8');

    const patchRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: { folderIcons: { SecretFolderToken: 'lock-unique-needle' } },
    });
    expect(patchRes.statusCode).toBe(200);

    // Hidden from tree
    const tree = (await get(`/api/notes/vaults/${vault.id}/tree`)).json<NoteVaultTreeResponse>();
    expect(tree.entries.some((e) => e.path.includes('.pocketagent'))).toBe(false);

    // Hidden from notes search
    const searchRes = await post('/api/notes/search', {
      query: 'SecretFolderToken',
      vaults: [vault.id],
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json<NotesSearchResponse>().results).toEqual([]);

    // Hidden from note read/save routes
    expect((await get(`/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent(VAULT_CONFIG_REL_PATH)}`)).statusCode).toBe(400);

    // Hidden from Pocket Agent file tools
    const deps = depsForVault(t, vault);
    expect((await runTool('read_file', { path: VAULT_CONFIG_REL_PATH }, deps)).isError).toBe(true);
    expect((await runTool('write_file', { path: VAULT_CONFIG_REL_PATH, content: '{}' }, deps)).isError).toBe(true);
    expect(
      (
        await runTool(
          'edit_file',
          { path: VAULT_CONFIG_REL_PATH, edits: [{ oldText: 'lock', newText: 'hack' }] },
          deps,
        )
      ).isError,
    ).toBe(true);
    const listRes = await runTool('list_dir', { path: vault.path }, deps);
    expect(listRes.isError).toBe(false);
    expect(listRes.output).not.toContain('.pocketagent-notes');

    const findRes = await runTool('find_files', { path: vault.path }, deps);
    expect(findRes.isError).toBe(false);
    expect(findRes.output).not.toContain('.pocketagent-notes');

    const grepRes = await runTool('grep_files', { path: vault.path, pattern: 'SecretFolderToken' }, deps);
    expect(grepRes.output).not.toContain('vault.json');
  });

  it('reports malformed, oversized, symlinked, and unsupported-version vault.json as read-only and never overwrites them', async () => {
    const vault = await createVault('Safety Checks', 'safety-checks');
    const cfgPath = path.join(vault.path, VAULT_CONFIG_REL_PATH);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

    // 1. Malformed JSON -> malformed=true, readOnly=true, PATCH refuses with 409 without overwriting
    const brokenText = '{ not valid json !!!';
    fs.writeFileSync(cfgPath, brokenText, 'utf8');
    const badRes = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(badRes.malformed).toBe(true);
    expect(badRes.readOnly).toBe(true);
    expect(badRes.error).toContain('Malformed JSON');
    const badPatch = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: badRes.version,
      patch: { folderIcons: { A: 'star' } },
    });
    expect(badPatch.statusCode).toBe(409);
    expect(fs.readFileSync(cfgPath, 'utf8')).toBe(brokenText);

    // 2. Refuse tier (minReaderVersion 2.0 > supported 1.0) -> readOnly=true, PATCH refuses with 409
    const futureText = JSON.stringify(
      { formatVersion: '2.0', minReaderVersion: '2.0', folderIcons: {}, dashboards: {} },
      null,
      2,
    );
    fs.writeFileSync(cfgPath, futureText, 'utf8');
    const refRes = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(refRes.malformed).toBe(false);
    expect(refRes.tier).toBe('refuse');
    expect(refRes.readOnly).toBe(true);
    expect(refRes.requiredFormatVersion).toBe('2.0');
    expect(refRes.raw).toBe(futureText);
    const refPatch = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: refRes.version,
      patch: { folderIcons: { A: 'star' } },
    });
    expect(refPatch.statusCode).toBe(409);
    expect(fs.readFileSync(cfgPath, 'utf8')).toBe(futureText);

    // 3. Per-section refuse: root is 1.0, `dashboards` requires minReaderVersion 2.0 ->
    // patching `dashboards` is refused with 409, patching `folderIcons` succeeds and preserves `dashboards` byte-for-byte!
    const sectionRefuseText = [
      '{',
      '  "dashboards": {"formatVersion": "2.0", "minReaderVersion": "2.0", "layout": "grid-v2"},',
      '  "folderIcons": {},',
      '  "formatVersion": "1.0",',
      '  "minReaderVersion": "1.0"',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, sectionRefuseText, 'utf8');
    const secGet = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(secGet.tier).toBe('full');
    expect(secGet.readOnly).toBe(false);
    expect(secGet.sectionTiers.dashboards).toBe('refuse');
    expect(secGet.readOnlySections).toEqual(['dashboards']);

    const denySec = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: secGet.version,
      patch: { dashboards: { main: { title: 'x' } } },
    });
    expect(denySec.statusCode).toBe(409);

    const allowOther = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: secGet.version,
      patch: { folderIcons: { Notes: 'book' } },
    });
    expect(allowOther.statusCode).toBe(200);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain(
      '  "dashboards": {"formatVersion": "2.0", "minReaderVersion": "2.0", "layout": "grid-v2"},',
    );

    // 4. Oversized file (> MAX_VAULT_CONFIG_BYTES) -> malformed=true, readOnly=true
    const huge = `{"formatVersion":"1.0","minReaderVersion":"1.0","blob":"${'x'.repeat(MAX_VAULT_CONFIG_BYTES + 100)}"}`;
    fs.writeFileSync(cfgPath, huge, 'utf8');
    const hugeRes = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(hugeRes.malformed).toBe(true);
    expect(hugeRes.readOnly).toBe(true);
    expect(hugeRes.error).toContain('exceeds maximum size');

    // 5. Symlinked vault.json -> refused via O_NOFOLLOW
    const outsideTarget = path.join(tmpExtra, 'outside-vault.json');
    fs.writeFileSync(outsideTarget, '{"formatVersion":"1.0","minReaderVersion":"1.0"}\n', 'utf8');
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(outsideTarget, cfgPath);
    const symRes = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(symRes.malformed).toBe(true);
    expect(symRes.readOnly).toBe(true);
    expect(symRes.error).toContain('symbolic link');
    const symPatch = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: { folderIcons: { X: 'y' } },
    });
    expect(symPatch.statusCode).toBe(409);
  });

  it('emits config_changed SSE events when vault.json is patched or modified externally', async () => {
    const vault = await createVault('Config Watch', 'config-watch');
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    try {
      await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

      // 1. In-app PATCH emits config_changed
      const p1 = await patch(`/api/notes/vaults/${vault.id}/config`, {
        baseVersion: null,
        patch: { folderIcons: { Work: 'briefcase' } },
      });
      expect(p1.statusCode).toBe(200);
      const v1 = p1.json<VaultConfigResponse>().version!;
      const evt1 = await sse.waitFor(
        (e): e is NoteVaultConfigChangedEvent => e.type === 'config_changed' && e.version === v1,
      );
      expect(evt1.vaultId).toBe(vault.id);

      // 2. External disk write (simulating git pull / another host) emits config_changed via explicit watcher!
      const cfgPath = path.join(vault.path, VAULT_CONFIG_REL_PATH);
      const externalJson = [
        '{',
        '  "dashboards": {},',
        '  "folderIcons": {',
        '    "Personal": "home",',
        '    "Work": "briefcase"',
        '  },',
        '  "formatVersion": "1.0",',
        '  "minReaderVersion": "1.0"',
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(cfgPath, externalJson, 'utf8');

      const evt2 = await sse.waitFor(
        (e): e is NoteVaultConfigChangedEvent =>
          e.type === 'config_changed' && e.version !== null && e.version !== v1,
      );
      expect(evt2.vaultId).toBe(vault.id);
      const refreshed = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
      expect(refreshed.version).toBe(evt2.version);
      expect(refreshed.config.folderIcons.Personal).toBe('home');
    } finally {
      sse.close();
    }
  });
});
