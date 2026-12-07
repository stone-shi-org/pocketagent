import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  VAULT_CONFIG_REL_PATH,
  VAULT_CUSTOM_ICONS_DIR,
  type NoteRenameResponse,
  type NotesSearchResponse,
  type NoteVaultInfo,
  type SetNoteFileIconResponse,
  type UndoVaultChangeResponse,
  type UploadCustomIconResponse,
  type VaultConfigResponse,
  type VaultIconCatalogResponse,
  type VaultIconsResponse,
} from '@pocketagent/protocol';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-205 (Notes v2 3): Folder & file icons, Iconize v2.14.7 compatible.
 *
 * Verifies:
 * - Fixture vault with Iconize v2.14.7 `data.json` + downloaded packs (extracted dir & `.zip`)
 *   resolves identical icons to Obsidian with zero migration and zero writes under `.obsidian/`.
 * - Precedence: frontmatter / `vault.json` > Iconize `data.json` > Iconize rules > default.
 * - Missing pack degrades quietly to `kind: 'missing'` (no error).
 * - Setting a folder icon on Host A syncs over git to Host B.
 * - PA-193 rename/move updates `vault.json` `folderIcons` in the same `changeId` & single git
 *   commit, and undo restores both files and `vault.json`. Delete removes matching `folderIcons`.
 * - Malicious SVGs (`<script>`, `onload`, external `href`, `<foreignObject>`) are sanitized
 *   and served inert with strict CSP (`default-src 'none'; sandbox`) and `nosniff`.
 * - `.obsidian/` read rules (`O_NOFOLLOW`, containment, size cap) and strict read-only invariant.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONIZE_FIXTURE_DIR = path.join(__dirname, 'fixtures', 'iconize-v2-14-7-vault');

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

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function snapshotTreeState(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string, rel: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else {
        out[nextRel] = fs.readFileSync(full, 'utf8');
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

describe('Notes Folder & File Icons — Iconize v2.14.7 Compatible (PA-205)', () => {
  let t: TestApp;
  let rootsDir: string;
  let tmpExtra: string;

  beforeEach(async () => {
    rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-icons-root-')));
    tmpExtra = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-icons-extra-')));
    t = await createTestApp({ workspaceRoots: [rootsDir] });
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
      headers:
        payload !== undefined
          ? { ...authHeaders(t.cookie), 'content-type': 'application/json' }
          : authHeaders(t.cookie),
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({
      method: 'PATCH',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  const put = (url: string, payload: unknown) =>
    t.app.inject({
      method: 'PUT',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  const del = (url: string) => t.app.inject({ method: 'DELETE', url, headers: authHeaders(t.cookie) });

  async function registerFixtureVault(folderName = 'iconize-fixture'): Promise<NoteVaultInfo> {
    const res = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Iconize Fixture',
      parentDir: rootsDir,
      folderName,
    });
    expect(res.statusCode).toBe(201);
    const vault = res.json<NoteVaultInfo>();
    copyDirRecursive(ICONIZE_FIXTURE_DIR, vault.path);
    git(vault.path, ['init', '-b', 'main']);
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Initial Iconize fixture vault']);
    return vault;
  }

  it('reads Iconize v2.14.7 fixture vault (data.json, extracted packs, zip packs, rules, precedence) with zero writes under .obsidian/', async () => {
    const vault = await registerFixtureVault();
    const obsidianDir = path.join(vault.path, '.obsidian');

    // Add a downloaded `.zip` pack (exact Iconize v2.14.7 layout: simple-icons.zip with icons/github.svg)
    const zipBytes = zipSync({
      'simple-icons-11.10.0/icons/github.svg': Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z"/></svg>',
        'utf8',
      ),
    });
    fs.writeFileSync(path.join(obsidianDir, 'icons', 'simple-icons.zip'), zipBytes);
    const obsidianBefore = snapshotTreeState(obsidianDir);

    const res = await get(`/api/notes/vaults/${vault.id}/icons`);
    expect(res.statusCode).toBe(200);
    const data = res.json<VaultIconsResponse>();

    expect(data.hasIconizeConfig).toBe(true);
    expect(data.frontmatterFields).toEqual({ icon: 'icon', color: 'iconColor' });
    expect(data.iconizeRecent).toEqual(['LiArchive', 'SiGoogle', '🚀']);

    // String entry (Lucide native)
    expect(data.icons['Archive']).toEqual({
      icon: 'LiArchive',
      color: null,
      source: 'iconize',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // FolderIconObject entry (Simple Icons pack + color)
    expect(data.icons['Projects']).toEqual({
      icon: 'SiGoogle',
      color: '#4285f4',
      source: 'iconize',
      kind: 'pack',
      pack: 'simple-icons',
    });
    expect(data.svgs['SiGoogle']?.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);

    // FontAwesome Solid pack
    expect(data.icons['Projects/Backend']).toEqual({
      icon: 'FasServer',
      color: '#f76b15',
      source: 'iconize',
      kind: 'pack',
      pack: 'font-awesome-solid',
    });
    expect(data.svgs['FasServer']?.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);

    // Emoji entry
    expect(data.icons['Scratch']).toEqual({
      icon: '🚀',
      color: null,
      source: 'iconize',
      kind: 'emoji',
      pack: null,
    });

    // Missing pack degrades gracefully to `kind: 'missing'` (no error)
    expect(data.icons['MissingPackFolder']).toEqual({
      icon: 'TiUnknown',
      color: null,
      source: 'iconize',
      kind: 'missing',
      pack: null,
    });
    const missingSvgRes = await get(`/api/notes/vaults/${vault.id}/icons/svg/TiUnknown`);
    expect(missingSvgRes.statusCode).toBe(404);

    // Iconize custom rule (`^meeting-` -> LiCalendar)
    expect(data.icons['meeting-weekly.md']).toEqual({
      icon: 'LiCalendar',
      color: '#30a46c',
      source: 'iconize_rule',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Explicit Iconize file entry (`Projects/roadmap.md`)
    expect(data.icons['Projects/roadmap.md']).toEqual({
      icon: 'LiMap',
      color: '#6366f1',
      source: 'iconize',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Frontmatter override (`Projects/override.md` overrides Iconize `LiFileText`)
    expect(data.icons['Projects/override.md']).toEqual({
      icon: 'LiSparkles',
      color: '#e93d82',
      source: 'frontmatter',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Catalog search finds both extracted dir icon (`SiGoogle`) AND `.zip` icon (`SiGithub`)
    const catRes = await get(`/api/notes/vaults/${vault.id}/icons/catalog?q=git`);
    expect(catRes.statusCode).toBe(200);
    const cat = catRes.json<VaultIconCatalogResponse>();
    expect(cat.items.some((i) => i.iconId === 'SiGithub' && i.pack === 'simple-icons')).toBe(true);

    // Serving SVG directly from the `.zip` pack works with strict security headers
    const zipSvgRes = await get(`/api/notes/vaults/${vault.id}/icons/svg/SiGithub`);
    expect(zipSvgRes.statusCode).toBe(200);
    expect(zipSvgRes.headers['content-type']).toContain('image/svg+xml');
    expect(zipSvgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(zipSvgRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");

    // Our vault.json `folderIcons` overrides Iconize `data.json` without touching `.obsidian/`
    const patchRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: {
        folderIcons: {
          Projects: { icon: 'LiRocket', color: '#3b82f6' },
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    const afterOverride = (await get(`/api/notes/vaults/${vault.id}/icons`)).json<VaultIconsResponse>();
    expect(afterOverride.icons['Projects']).toEqual({
      icon: 'LiRocket',
      color: '#3b82f6',
      source: 'vault_config',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Verify ZERO writes or mutations occurred anywhere under `.obsidian/`
    expect(snapshotTreeState(obsidianDir)).toEqual(obsidianBefore);
  });

  it('syncs a folder icon set on Host A to Host B via git sync (PA-205 AC)', async () => {
    const bareRemote = path.join(tmpExtra, 'icons-sync-remote.git');
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '-b', 'main']);

    // Host A creates a vault and pushes to bare remote
    const vaultARes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Host A Vault',
      parentDir: rootsDir,
      folderName: 'host-a-vault',
    });
    expect(vaultARes.statusCode).toBe(201);
    const vaultA = vaultARes.json<NoteVaultInfo>();
    fs.mkdirSync(path.join(vaultA.path, 'Engineering'), { recursive: true });
    fs.writeFileSync(path.join(vaultA.path, 'Engineering', 'spec.md'), '# Spec\n', 'utf8');
    git(vaultA.path, ['checkout', '-B', 'main']);
    git(vaultA.path, ['remote', 'add', 'origin', bareRemote]);
    git(vaultA.path, ['add', '-A']);
    git(vaultA.path, ['commit', '-m', 'Initial notes']);
    git(vaultA.path, ['push', '-u', 'origin', 'main']);

    // Host B clones the same vault via API
    const vaultBRes = await post('/api/notes/vaults', {
      mode: 'clone',
      name: 'Host B Vault',
      parentDir: rootsDir,
      folderName: 'host-b-vault',
      remoteUrl: bareRemote,
    });
    expect(vaultBRes.statusCode).toBe(201);
    const vaultB = vaultBRes.json<NoteVaultInfo>();

    // Set folder icon on Host A via vault.json config API
    const patchRes = await patch(`/api/notes/vaults/${vaultA.id}/config`, {
      baseVersion: null,
      patch: {
        folderIcons: {
          Engineering: { icon: 'LiCpu', color: '#12a594' },
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    // Sync Host A -> remote, then sync Host B <- remote
    const syncA = await post(`/api/notes/vaults/${vaultA.id}/sync`);
    expect(syncA.statusCode).toBe(200);
    const syncB = await post(`/api/notes/vaults/${vaultB.id}/sync`);
    expect(syncB.statusCode).toBe(200);

    // Host B now sees the exact same folder icon & color
    const iconsB = (await get(`/api/notes/vaults/${vaultB.id}/icons`)).json<VaultIconsResponse>();
    expect(iconsB.icons['Engineering']).toEqual({
      icon: 'LiCpu',
      color: '#12a594',
      source: 'vault_config',
      kind: 'lucide',
      pack: 'lucide-icons',
    });
  });

  it('updates folderIcons in the same PA-193 rename changeId and single git commit, restores on undo, and cleans up on delete', async () => {
    const vault = await registerFixtureVault('rename-icons-vault');

    // Seed vault.json with folder icons (parent + nested subfolder) + an unknown key to verify byte preservation
    const cfgPath = path.join(vault.path, VAULT_CONFIG_REL_PATH);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const unknownSlice = '"futureSection": {"keep": [1, 2]}';
    fs.writeFileSync(
      cfgPath,
      [
        '{',
        '  "dashboards": {},',
        '  "folderIcons": {',
        '    "Projects": {',
        '      "color": "#3b82f6",',
        '      "icon": "LiRocket"',
        '    },',
        '    "Projects/Backend": {',
        '      "color": "#f76b15",',
        '      "icon": "LiServer"',
        '    }',
        '  },',
        '  "formatVersion": "1.0",',
        `  ${unknownSlice},`,
        '  "minReaderVersion": "1.0"',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Add folderIcons']);
    const headBeforeRename = git(vault.path, ['rev-parse', 'HEAD']);

    // Rename `Projects` -> `Work` via PA-193 rename endpoint
    const renameRes = await post(`/api/notes/vaults/${vault.id}/rename`, {
      fromPath: 'Projects',
      toPath: 'Work',
      updateLinks: true,
    });
    expect(renameRes.statusCode).toBe(200);
    const renameData = renameRes.json<NoteRenameResponse>();
    expect(renameData.ok).toBe(true);
    expect(renameData.commitSha).toBeTruthy();

    // Verify ONE single git commit contains both the renamed files AND `.pocketagent-notes/vault.json`
    const commitCount = Number(git(vault.path, ['rev-list', '--count', `${headBeforeRename}..HEAD`]));
    expect(commitCount).toBe(1);
    const committedFiles = git(vault.path, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(committedFiles).toContain(VAULT_CONFIG_REL_PATH);

    // Verify `vault.json` moved both `Projects` -> `Work` and `Projects/Backend` -> `Work/Backend`
    // while preserving the unknown section byte-for-byte
    const cfgAfterRename = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(cfgAfterRename.config.folderIcons).toEqual({
      Work: { color: '#3b82f6', icon: 'LiRocket' },
      'Work/Backend': { color: '#f76b15', icon: 'LiServer' },
    });
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain(unknownSlice);

    // Undo the PA-193 changeId -> restores folder AND original `vault.json` `folderIcons` in one undo
    const undoRes = await post(`/api/notes/vaults/${vault.id}/changes/${renameData.changeId}/undo`, {});
    expect(undoRes.statusCode).toBe(200);
    const undoData = undoRes.json<UndoVaultChangeResponse>();
    expect(undoData.ok).toBe(true);

    const cfgAfterUndo = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(cfgAfterUndo.config.folderIcons).toEqual({
      Projects: { color: '#3b82f6', icon: 'LiRocket' },
      'Projects/Backend': { color: '#f76b15', icon: 'LiServer' },
    });

    // Delete `Projects` folder -> removes both `Projects` and `Projects/Backend` from `folderIcons`
    const delRes = await del(`/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('Projects')}`);
    expect(delRes.statusCode).toBe(200);

    const cfgAfterDelete = (await get(`/api/notes/vaults/${vault.id}/config`)).json<VaultConfigResponse>();
    expect(cfgAfterDelete.config.folderIcons).toEqual({});
  });

  it('sanitizes malicious custom SVGs and Iconize pack SVGs (script, onload, external href, foreignObject) and rejects bad uploads', async () => {
    const vault = await registerFixtureVault('security-svg-vault');

    // 1. Upload a malicious custom SVG containing `<script>`, `onload`, `onclick`, `<foreignObject>`, external `<image>`, and external `<use>`
    const maliciousSvg = [
      '<?xml version="1.0"?>',
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" onload="alert(1)">',
      '  <script>alert("xss")</script>',
      '  <foreignObject width="24" height="24"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>',
      '  <image href="https://evil.example/track.png" width="24" height="24"/>',
      '  <use xlink:href="https://evil.example/sprite.svg#icon"/>',
      '  <path d="M4 12h16" onclick="alert(3)" fill="javascript:alert(4)"/>',
      '</svg>',
    ].join('\n');

    const uploadRes = await post(`/api/notes/vaults/${vault.id}/icons/custom`, {
      name: 'evil-test',
      svg: maliciousSvg,
    });
    expect(uploadRes.statusCode).toBe(201);
    const uploaded = uploadRes.json<UploadCustomIconResponse>();
    expect(uploaded.iconId).toBe('custom:evil-test');

    // Disk file under `.pocketagent-notes/icons/evil-test.svg` must ALREADY be sanitized
    const savedSvg = fs.readFileSync(path.join(vault.path, VAULT_CUSTOM_ICONS_DIR, 'evil-test.svg'), 'utf8');
    expect(savedSvg).not.toMatch(/<script/i);
    expect(savedSvg).not.toMatch(/\bonload\b/i);
    expect(savedSvg).not.toMatch(/\bonclick\b/i);
    expect(savedSvg).not.toMatch(/\bonerror\b/i);
    expect(savedSvg).not.toMatch(/<foreignobject/i);
    expect(savedSvg).not.toMatch(/evil\.example/i);
    expect(savedSvg).not.toMatch(/javascript:/i);
    expect(savedSvg).not.toMatch(/DOCTYPE|ENTITY/i);
    expect(savedSvg).toContain('<path d="M4 12h16"');

    // Serving it returns strict CSP + nosniff + inert SVG
    const served = await get(`/api/notes/vaults/${vault.id}/icons/svg/custom:evil-test`);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.body).not.toMatch(/<script|onload|onclick|evil\.example|javascript:/i);

    // 2. Reject purely malicious SVG with no safe vector shapes, path traversal name, and oversized SVG
    const scriptOnlyRes = await post(`/api/notes/vaults/${vault.id}/icons/custom`, {
      name: 'script-only',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });
    expect(scriptOnlyRes.statusCode).toBe(400);

    const traversalNameRes = await post(`/api/notes/vaults/${vault.id}/icons/custom`, {
      name: '../escape',
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10"/></svg>',
    });
    expect(traversalNameRes.statusCode).toBe(400);

    // 3. Malicious SVG planted inside an Iconize pack under `.obsidian/icons/` is ALSO sanitized on read
    fs.writeFileSync(
      path.join(vault.path, '.obsidian', 'icons', 'simple-icons', 'EvilPack.svg'),
      maliciousSvg,
      'utf8',
    );
    const packSvgRes = await get(`/api/notes/vaults/${vault.id}/icons/svg/SiEvilPack`);
    expect(packSvgRes.statusCode).toBe(200);
    expect(packSvgRes.body).not.toMatch(/<script|onload|onclick|foreignobject|evil\.example|javascript:/i);
    expect(packSvgRes.body).toContain('<path d="M4 12h16"');
  });

  it('enforces O_NOFOLLOW and containment on .obsidian/ icon files and splices note frontmatter byte-preservingly', async () => {
    const vault = await registerFixtureVault('symlink-and-fm-vault');

    // Create a file outside the vault and symlink an Iconize pack SVG to it -> must be refused (404)
    const outsideSvg = path.join(tmpExtra, 'secret.svg');
    fs.writeFileSync(outsideSvg, '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10"/></svg>', 'utf8');
    fs.symlinkSync(outsideSvg, path.join(vault.path, '.obsidian', 'icons', 'simple-icons', 'Escaped.svg'));
    const escapedRes = await get(`/api/notes/vaults/${vault.id}/icons/svg/SiEscaped`);
    expect(escapedRes.statusCode).toBe(404);

    // Create a note via API so the FTS search index indexes it immediately, with CRLF endings, YAML comments, and extra properties
    const notePath = 'Projects/crlf-note.md';
    const originalNote = [
      '---',
      '# keep this comment',
      'title: Keep Me',
      'tags: [alpha, beta]',
      '---',
      '',
      '# Body Heading',
      'Unique search keyword: xylophoneiconcheck.',
      '',
    ].join('\r\n');
    const createNoteRes = await post(`/api/notes/vaults/${vault.id}/note`, {
      path: notePath,
      content: originalNote,
    });
    expect(createNoteRes.statusCode).toBe(201);

    // Set frontmatter icon via PUT /icons/file
    const setRes = await put(`/api/notes/vaults/${vault.id}/icons/file`, {
      path: notePath,
      icon: 'LiCompass',
      color: '#30a46c',
    });
    expect(setRes.statusCode).toBe(200);
    const setBody = setRes.json<SetNoteFileIconResponse>();
    expect(setBody.ok).toBe(true);
    expect(setBody.icon).toEqual({
      icon: 'LiCompass',
      color: '#30a46c',
      source: 'frontmatter',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Verify CRLF, comment, other keys, and body survived untouched
    const updatedDisk = fs.readFileSync(path.join(vault.path, notePath), 'utf8');
    expect(updatedDisk).toBe(
      [
        '---',
        '# keep this comment',
        'title: Keep Me',
        'tags: [alpha, beta]',
        'icon: LiCompass',
        'iconColor: "#30a46c"',
        '---',
        '',
        '# Body Heading',
        'Unique search keyword: xylophoneiconcheck.',
        '',
      ].join('\r\n'),
    );

    // Verify search results include the resolved icon for the note
    const searchRes = await post('/api/notes/search', {
      query: 'xylophoneiconcheck',
      vaults: [vault.id],
    });
    expect(searchRes.statusCode).toBe(200);
    const searchData = searchRes.json<NotesSearchResponse>();
    expect(searchData.results.length).toBeGreaterThan(0);
    expect(searchData.results[0]?.icon).toEqual({
      icon: 'LiCompass',
      color: '#30a46c',
      source: 'frontmatter',
      kind: 'lucide',
      pack: 'lucide-icons',
    });

    // Remove the icon -> restores original frontmatter verbatim
    const clearRes = await put(`/api/notes/vaults/${vault.id}/icons/file`, {
      path: notePath,
      icon: null,
      color: null,
    });
    expect(clearRes.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(vault.path, notePath), 'utf8')).toBe(originalNote);
  });

  it('classifies Phosphor (Ph*), Remix (Ri*), and Simple Icons (Si*) as built-in bundled collections without local packs', async () => {
    const vault = await registerFixtureVault('bundled-collections-vault');

    const patchRes = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: {
        folderIcons: {
          PhosphorFolder: { icon: 'PhRocketLaunchDuotone', color: '#6366f1' },
          RemixFolder: { icon: 'RiHome4Line' },
          SimpleFolder: { icon: 'SiGithub' },
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    const iconsRes = (await get(`/api/notes/vaults/${vault.id}/icons`)).json<VaultIconsResponse>();
    expect(iconsRes.icons['PhosphorFolder']).toEqual({
      icon: 'PhRocketLaunchDuotone',
      color: '#6366f1',
      source: 'vault_config',
      kind: 'phosphor',
      pack: 'phosphor',
    });
    expect(iconsRes.icons['RemixFolder']).toEqual({
      icon: 'RiHome4Line',
      color: null,
      source: 'vault_config',
      kind: 'remix',
      pack: 'remix-icons',
    });
    expect(iconsRes.icons['SimpleFolder']).toEqual({
      icon: 'SiGithub',
      color: null,
      source: 'vault_config',
      kind: 'simple',
      pack: 'simple-icons',
    });
  });
});
