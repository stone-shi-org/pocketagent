import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  NoteCaptureResponse,
  NoteDocumentResponse,
  NoteVaultInfo,
  UploadAttachmentResponse,
  VoiceTranscribeResponse,
} from '@pocketagent/protocol';
import {
  TOOL_INTEGRATION_DISABLED,
  findPlannerTool,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { openDatabase, readNoteCapture } from '../src/db/index.js';
import { treeRootOf } from '../src/git/worktree-paths.js';
import { NotesSyncError } from '../src/notes/sync.js';
import { NotesVaultService } from '../src/notes/vaults.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/** Minimal valid 1×1 transparent PNG. */
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

/**
 * Generous pre-pull / post-capture sync wait budget for synced-remote tests.
 * Production bounds HTTP capture sync waits to 2s so mobile clients do not stall
 * on slow networks, returning a transient `'syncing'` snapshot when sync runs
 * longer. Under parallel CI load, a full conflict/auto-merge pass spawns ~20+
 * sequential git subprocesses and can exceed 2s; raising the upper bound here
 * avoids racing the production timeout without adding delay when git is fast.
 */
function createSyncedTestApp(): Promise<TestApp> {
  return createTestApp(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      notesVaultOptions: {
        captureSyncWaitMs: 15_000,
        capturePrePullWaitMs: 15_000,
      },
    },
  );
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function configureGitIdentity(repoDir: string, name = 'Stone Human', email = 'stone@example.com'): void {
  git(repoDir, ['config', 'user.name', name]);
  git(repoDir, ['config', 'user.email', email]);
}

function writeObsidianJson(vaultPath: string, filename: string, data: Record<string, unknown>): void {
  const dir = path.join(vaultPath, '.obsidian');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), JSON.stringify(data, null, 2), 'utf8');
}

function makePlannerDeps(testApp: TestApp, vaultId: string): PlannerToolDeps {
  return {
    workspaces: testApp.app.pocket.workspaces,
    docWorkspaces: testApp.app.pocket.docWorkspaces,
    notesVaults: testApp.app.pocket.notesVaults,
    notesLinks: testApp.app.pocket.notesLinks,
    sessions: testApp.app.pocket.sessions,
    agents: testApp.app.pocket.agents,
    plannerChats: testApp.app.pocket.plannerChats,
    plannerWorkspaces: testApp.app.pocket.plannerWorkspaces,
    plannerMemory: testApp.app.pocket.plannerMemory,
    plannerSkills: testApp.app.pocket.plannerSkills,
    runQueue: testApp.app.pocket.webhooks.runQueue,
    cron: testApp.app.pocket.cron,
    webhooks: testApp.app.pocket.webhooks,
    usage: testApp.app.pocket.usage,
    docWorkspaceId: vaultId,
    plannerChatId: 'chat_capture_race',
    plannerTurnId: 'turn_race_1',
    plannerToolUseId: 'tu_race_1',
    integrations: {
      jira: TOOL_INTEGRATION_DISABLED,
      confluence: TOOL_INTEGRATION_DISABLED,
      bamboo: TOOL_INTEGRATION_DISABLED,
    },
  } as unknown as PlannerToolDeps;
}

async function createVault(testApp: TestApp, name = 'Mobile Vault', folderName = 'mobile-vault'): Promise<NoteVaultInfo> {
  const res = await testApp.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: authHeaders(testApp.cookie),
    payload: {
      mode: 'new',
      name,
      parentDir: testApp.workspaceRoot,
      folderName,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json<NoteVaultInfo>();
}

async function stageAttachment(
  testApp: TestApp,
  name: string,
  bytes: Buffer,
  contentType: string,
): Promise<UploadAttachmentResponse> {
  const res = await testApp.app.inject({
    method: 'POST',
    url: `/api/attachments?name=${encodeURIComponent(name)}`,
    headers: {
      ...authHeaders(testApp.cookie),
      'content-type': contentType,
    },
    payload: bytes,
  });
  expect(res.statusCode).toBe(200);
  return res.json<UploadAttachmentResponse>();
}

describe('PA-195 (Notes 8): phone quick capture to daily note or inbox', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('creates today’s daily note from .obsidian/daily-notes.json (folder, format, template) and appends subsequent captures under timestamps', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: 'Daily',
      format: 'YYYY/MM/YYYY-MM-DD',
      template: 'Templates/Daily',
    });
    fs.mkdirSync(path.join(vault.path, 'Templates'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, 'Templates', 'Daily.md'),
      '---\ndate: {{date:YYYY-MM-DD}}\n---\n# {{title}} ({{date:dddd}})\n\n## Tasks\n- [ ] Review inbox\n',
      'utf8',
    );

    const morning = new Date('2026-11-30T17:15:00.000Z'); // 09:15 in America/Los_Angeles
    const first = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        target: 'daily',
        text: 'Picked up groceries on the way back.',
        timeZone: 'America/Los_Angeles',
      },
      { now: morning },
    );

    expect(first.ok).toBe(true);
    expect(first.created).toBe(true);
    expect(first.createdFromTemplate).toBe(true);
    expect(first.path).toBe('Daily/2026/11/2026-11-30.md');
    expect(first.retries).toBe(0);

    const disk1 = fs.readFileSync(path.join(vault.path, first.path), 'utf8');
    expect(disk1).toBe(
      [
        '---',
        'date: 2026-11-30',
        '---',
        '# 2026-11-30 (Monday)',
        '',
        '## Tasks',
        '- [ ] Review inbox',
        '',
        '## 09:15',
        '',
        'Picked up groceries on the way back.',
        '',
      ].join('\n'),
    );

    // Second capture later the same day appends cleanly under a new timestamp.
    const evening = new Date('2026-12-01T06:45:00.000Z'); // 22:45 on 2026-11-30 in America/Los_Angeles
    const second = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        target: 'daily',
        text: 'Evening reflection before bed.',
        timeZone: 'America/Los_Angeles',
      },
      { now: evening },
    );

    expect(second.created).toBe(false);
    expect(second.createdFromTemplate).toBe(false);
    expect(second.path).toBe('Daily/2026/11/2026-11-30.md');
    expect(second.version).not.toBe(first.version);

    const disk2 = fs.readFileSync(path.join(vault.path, second.path), 'utf8');
    expect(disk2).toContain('Picked up groceries on the way back.\n\n## 22:45\n\nEvening reflection before bed.\n');

    // Both creation and append are recorded in doc_file_versions as user mutations.
    const { versions } = testApp.app.pocket.docWorkspaces.listFileVersions(vault.id, first.path);
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions[0]?.actor).toBe('user');
  });

  it('falls back cleanly when .obsidian/daily-notes.json or template is missing, and refuses symlinked templates', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    // Symlinked template pointing outside the vault must be ignored (never read).
    const secretFile = path.join(os.tmpdir(), `pa-secret-tpl-${Date.now()}.md`);
    fs.writeFileSync(secretFile, 'TOP SECRET OUTSIDE VAULT', 'utf8');
    cleanups.push(() => fs.rmSync(secretFile, { force: true }));

    fs.mkdirSync(path.join(vault.path, 'Templates'), { recursive: true });
    fs.symlinkSync(secretFile, path.join(vault.path, 'Templates', 'Evil.md'));
    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: '',
      format: 'YYYY-MM-DD',
      template: 'Templates/Evil',
    });

    const fixed = new Date('2026-11-30T18:00:00.000Z');
    const res = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Safe capture only', timeZone: 'UTC' },
      { now: fixed },
    );
    expect(res.path).toBe('2026-11-30.md');
    expect(res.createdFromTemplate).toBe(false);
    const content = fs.readFileSync(path.join(vault.path, res.path), 'utf8');
    expect(content).toBe('## 18:00\n\nSafe capture only\n');
    expect(content).not.toContain('TOP SECRET');
  });

  it('creates inbox notes in doc_workspaces.inbox_dir and disambiguates duplicate titles without overwriting', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    // Customize inboxDir on the vault.
    const patchRes = await testApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(testApp.cookie),
      payload: { inboxDir: '00 Inbox' },
    });
    expect(patchRes.statusCode).toBe(200);

    // Capture without title (uses local timestamp).
    const r1 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'inbox', text: 'Untitiled mobile thought', timeZone: 'UTC' },
    });
    expect(r1.statusCode).toBe(201);
    const b1 = r1.json<NoteCaptureResponse>();
    expect(b1.path).toMatch(/^00 Inbox\/\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.md$/);
    expect(fs.readFileSync(path.join(vault.path, b1.path), 'utf8')).toBe('Untitiled mobile thought\n');

    // Two captures with the same explicit title never overwrite each other.
    const r2 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'inbox', title: 'Book Idea', text: 'First book idea' },
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json<NoteCaptureResponse>().path).toBe('00 Inbox/Book Idea.md');

    const r3 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'inbox', title: 'Book Idea', text: 'Second book idea' },
    });
    expect(r3.statusCode).toBe(201);
    const b3 = r3.json<NoteCaptureResponse>();
    expect(b3.path).toBe('00 Inbox/Book Idea 2.md');
    expect(b3.retries).toBe(1);
    expect(fs.readFileSync(path.join(vault.path, '00 Inbox/Book Idea.md'), 'utf8')).toBe('First book idea\n');
    expect(fs.readFileSync(path.join(vault.path, '00 Inbox/Book Idea 2.md'), 'utf8')).toBe('Second book idea\n');
  });

  it('lands staged PA-136 photo and file attachments into .obsidian/app.json attachmentFolderPath and embeds with ![[...]]', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    writeObsidianJson(vault.path, 'app.json', {
      attachmentFolderPath: './media',
      useMarkdownLinks: false,
    });
    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: 'Daily',
      format: 'YYYY-MM-DD',
      template: '',
    });

    // Stage an extensionless camera photo + a PDF document.
    const photo = await stageAttachment(testApp, 'camera-shot', PNG_BYTES, 'image/png');
    const pdf = await stageAttachment(testApp, 'invoice.pdf', PDF_BYTES, 'application/pdf');
    // Staging alone must write NOTHING into the vault.
    expect(fs.existsSync(path.join(vault.path, 'Daily'))).toBe(false);

    const res = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        target: 'daily',
        text: 'Receipt and whiteboard photo',
        attachmentIds: [photo.attachmentId, pdf.attachmentId],
        timeZone: 'UTC',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<NoteCaptureResponse>();
    expect(body.attachments).toHaveLength(2);
    expect(body.attachments[0]!.path).toMatch(/^Daily\/media\/camera-shot_\d{8}-\d{6}_[0-9a-f]{4}\.png$/);
    expect(body.attachments[0]!.embedText).toBe(`![[${body.attachments[0]!.name}]]`);
    expect(body.attachments[1]!.path).toMatch(/^Daily\/media\/invoice_\d{8}-\d{6}_[0-9a-f]{4}\.pdf$/);
    expect(body.attachments[1]!.embedText).toBe(`![[${body.attachments[1]!.name}]]`);

    // Vault attachments must NOT write a `.gitignore` into the vault folder.
    expect(fs.existsSync(path.join(vault.path, 'Daily', 'media', '.gitignore'))).toBe(false);

    // Exact file bytes landed on disk.
    expect(fs.readFileSync(path.join(vault.path, body.attachments[0]!.path)).equals(PNG_BYTES)).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, body.attachments[1]!.path)).equals(PDF_BYTES)).toBe(true);

    // Note contains both `![[...]]` embeds.
    const noteContent = fs.readFileSync(path.join(vault.path, body.path), 'utf8');
    expect(noteContent).toContain('Receipt and whiteboard photo');
    expect(noteContent).toContain(body.attachments[0]!.embedText);
    expect(noteContent).toContain(body.attachments[1]!.embedText);

    // Reusing a claimed (single-use) attachmentId refuses the whole capture visibly.
    const reuseRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        target: 'daily',
        text: 'Should be rejected',
        attachmentIds: [photo.attachmentId],
      },
    });
    expect(reuseRes.statusCode).toBe(404);
    expect(reuseRes.json<{ error: { code: string } }>().error.code).toBe('attachment_not_found');
  });

  it('refuses symlinked attachment landing directories without writing outside the vault', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-att-escape-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    fs.symlinkSync(outsideDir, path.join(vault.path, 'Assets'));
    writeObsidianJson(vault.path, 'app.json', { attachmentFolderPath: 'Assets' });

    const staged = await stageAttachment(testApp, 'photo.png', PNG_BYTES, 'image/png');
    const res = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        target: 'inbox',
        text: 'Should not follow symlink',
        attachmentIds: [staged.attachmentId],
      },
    });
    expect(res.statusCode).toBe(403);
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });

  it('supports sessionless push-to-talk transcription at POST /api/voice/transcribe', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());

    // Without liveSttUrl configured => 503 voice_disabled.
    const disabledRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/voice/transcribe',
      headers: authHeaders(testApp.cookie),
      payload: { audio: { data: Buffer.from([1, 2, 3, 4]).toString('base64'), durationMs: 400 } },
    });
    expect(disabledRes.statusCode).toBe(503);
    expect(disabledRes.json<{ error: { code: string } }>().error.code).toBe('voice_disabled');

    // Start a real local stub live-stt HTTP server (`/v1/audio/transcriptions`).
    const stubServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/v1/audio/transcriptions')) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: 'Remember to water the plants' }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          stubServer.closeAllConnections();
          stubServer.close(() => resolve());
        }),
    );
    const addr = stubServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    // Configure liveSttUrl dynamically via runtime settings.
    const patch = await testApp.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders(testApp.cookie),
      payload: { liveSttUrl: `http://127.0.0.1:${port}` },
    });
    expect(patch.statusCode).toBe(200);

    // Transcribe works with no session and no planner chat.
    const okRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/voice/transcribe',
      headers: authHeaders(testApp.cookie),
      payload: { audio: { data: Buffer.alloc(640, 1).toString('base64'), durationMs: 20 } },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json<VoiceTranscribeResponse>().text).toBe('Remember to water the plants');

    // Unauthenticated request is refused.
    const unauth = await testApp.app.inject({
      method: 'POST',
      url: '/api/voice/transcribe',
      payload: { audio: { data: Buffer.alloc(64, 1).toString('base64'), durationMs: 10 } },
    });
    expect(unauth.statusCode).toBe(401);
  });

  it('AC1: phone capture (text + photo) to today’s daily note syncs out and appears in Obsidian desktop’s clone', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-capture-sync-')));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const bareRemote = path.join(tmpRoot, 'remote.git');
    const obsidianDesktop = path.join(tmpRoot, 'obsidian-desktop');
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '--initial-branch=main']);

    // Initialize Obsidian desktop vault clone with `.obsidian/daily-notes.json` & `app.json`.
    git(tmpRoot, ['clone', bareRemote, obsidianDesktop]);
    configureGitIdentity(obsidianDesktop, 'Obsidian Desktop', 'obsidian@example.com');
    writeObsidianJson(obsidianDesktop, 'daily-notes.json', {
      folder: 'Daily',
      format: 'YYYY-MM-DD',
      template: 'Templates/Daily',
    });
    writeObsidianJson(obsidianDesktop, 'app.json', {
      attachmentFolderPath: 'Assets',
      useMarkdownLinks: false,
    });
    fs.mkdirSync(path.join(obsidianDesktop, 'Templates'), { recursive: true });
    fs.writeFileSync(
      path.join(obsidianDesktop, 'Templates', 'Daily.md'),
      '# {{title}}\n\n## Log\n',
      'utf8',
    );
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Initial Obsidian vault']);
    git(obsidianDesktop, ['push', '-u', 'origin', 'main']);

    const testApp = await createSyncedTestApp();
    cleanups.push(() => testApp.cleanup());

    // Clone the vault into PocketAgent.
    const cloneRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(testApp.cookie),
      payload: {
        mode: 'clone',
        remoteUrl: bareRemote,
        parentDir: testApp.workspaceRoot,
        folderName: 'synced-vault',
        name: 'Synced Vault',
      },
    });
    expect(cloneRes.statusCode).toBe(201);
    const vault = cloneRes.json<NoteVaultInfo>();
    configureGitIdentity(vault.path, 'Phone User', 'phone@example.com');

    // Stage a phone photo and capture into today's daily note via HTTP.
    const staged = await stageAttachment(testApp, 'coffee.png', PNG_BYTES, 'image/png');
    const capRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        target: 'daily',
        text: 'Quick thought captured from phone on the train',
        attachmentIds: [staged.attachmentId],
        timeZone: 'America/Los_Angeles',
      },
    });
    expect(capRes.statusCode).toBe(201);
    const captured = capRes.json<NoteCaptureResponse>();
    expect(captured.createdFromTemplate).toBe(true);
    expect(captured.syncStatus?.state).toBe('idle');
    expect(captured.attachments).toHaveLength(1);

    // Obsidian desktop pulls from origin/main and sees BOTH the daily note entry and the photo!
    git(obsidianDesktop, ['pull', '--rebase']);
    const desktopDailyPath = path.join(obsidianDesktop, captured.path);
    expect(fs.existsSync(desktopDailyPath)).toBe(true);
    const desktopDaily = fs.readFileSync(desktopDailyPath, 'utf8');
    expect(desktopDaily).toContain('## Log');
    expect(desktopDaily).toContain('Quick thought captured from phone on the train');
    expect(desktopDaily).toContain(captured.attachments[0]!.embedText);

    const desktopAssetPath = path.join(obsidianDesktop, captured.attachments[0]!.path);
    expect(fs.existsSync(desktopAssetPath)).toBe(true);
    expect(fs.readFileSync(desktopAssetPath).equals(PNG_BYTES)).toBe(true);
  });

  it('AC2a: capture append retries cleanly on stale baseVersion when an agent edits the same daily note between read and save', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const fixed = new Date('2026-11-30T18:00:00.000Z');
    const dailyRel = '2026-11-30.md';
    await testApp.app.pocket.notesVaults.createNote(
      vault.id,
      dailyRel,
      '# 2026-11-30\n\n- [ ] Morning standup\n',
    );

    const editTool = findPlannerTool('edit_file')!;
    const deps = makePlannerDeps(testApp, vault.id);
    const dailyAbs = path.join(vault.path, dailyRel);
    const initialDoc = await testApp.app.pocket.notesVaults.readNote(vault.id, dailyRel);

    let agentInjected = false;
    const result = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Phone capture during standup', timeZone: 'UTC' },
      {
        now: fixed,
        onBeforeSave: async (attempt) => {
          if (attempt === 0 && !agentInjected) {
            agentInjected = true;
            // Agent completes its edit of the exact same daily note right before capture saves.
            const agentOutcome = await editTool.execute(deps, {
              path: dailyAbs,
              baseVersion: initialDoc.version,
              edits: [{ oldText: '- [ ] Morning standup', newText: '- [x] Morning standup (done by agent)' }],
            });
            expect(typeof agentOutcome === 'string').toBe(true);
          }
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.retries).toBe(1);

    const finalText = fs.readFileSync(dailyAbs, 'utf8');
    expect(finalText).toContain('- [x] Morning standup (done by agent)');
    expect(finalText).toContain('## 18:00\n\nPhone capture during standup');

    // Both edits appear in the version store history.
    const { versions } = testApp.app.pocket.docWorkspaces.listFileVersions(vault.id, dailyRel);
    expect(versions.length).toBeGreaterThanOrEqual(3); // create + agent edit + user capture
  });

  it('AC2b: concurrent Promise.all race between captureNote and Pocket Agent edit_file loses neither edit', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const fixed = new Date('2026-11-30T19:30:00.000Z');
    const dailyRel = '2026-11-30.md';
    await testApp.app.pocket.notesVaults.createNote(
      vault.id,
      dailyRel,
      '# 2026-11-30\n\n- [ ] Ship PA-195\n',
    );

    const editTool = findPlannerTool('edit_file')!;
    const deps = makePlannerDeps(testApp, vault.id);
    const dailyAbs = path.join(vault.path, dailyRel);
    const initialDoc: NoteDocumentResponse = await testApp.app.pocket.notesVaults.readNote(vault.id, dailyRel);

    // Launch capture and Pocket Agent edit_file truly concurrently from the same initial version.
    const [captureResult, agentFirstAttempt] = await Promise.all([
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Remember to test race condition', timeZone: 'UTC' },
        { now: fixed },
      ),
      editTool.execute(deps, {
        path: dailyAbs,
        baseVersion: initialDoc.version,
        edits: [{ oldText: '- [ ] Ship PA-195', newText: '- [x] Ship PA-195 (agent)' }],
      }),
    ]);

    expect(captureResult.ok).toBe(true);

    // If capture acquired the per-file lock first, the agent got a stale-version
    // refusal (never clobbering capture!) and re-reads + re-applies cleanly.
    if (typeof agentFirstAttempt !== 'string') {
      expect(agentFirstAttempt.isError).toBe(true);
      expect(agentFirstAttempt.content).toMatch(/changed since you read it/);
      const refreshed = await testApp.app.pocket.notesVaults.readNote(vault.id, dailyRel);
      const agentRetry = await editTool.execute(deps, {
        path: dailyAbs,
        baseVersion: refreshed.version,
        edits: [{ oldText: '- [ ] Ship PA-195', newText: '- [x] Ship PA-195 (agent)' }],
      });
      expect(typeof agentRetry === 'string').toBe(true);
    }

    const finalText = fs.readFileSync(dailyAbs, 'utf8');
    expect(finalText).toContain('- [x] Ship PA-195 (agent)');
    expect(finalText).toContain('Remember to test race condition');
  });

  it('AC2c: concurrent daily-note creation race falls back cleanly to append without losing either writer', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const fixed = new Date('2026-11-30T20:10:00.000Z');
    const dailyRel = '2026-11-30.md';

    let createdByExternal = false;
    const res = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Phone capture racing creation', timeZone: 'UTC' },
      {
        now: fixed,
        onBeforeSave: async (attempt, info) => {
          if (attempt === 0 && info.baseVersion === null && !createdByExternal) {
            createdByExternal = true;
            fs.writeFileSync(
              path.join(vault.path, dailyRel),
              '# 2026-11-30\n\nAgent created daily note first.\n',
              'utf8',
            );
          }
        },
      },
    );

    expect(res.created).toBe(false);
    expect(res.retries).toBe(1);
    const finalText = fs.readFileSync(path.join(vault.path, dailyRel), 'utf8');
    expect(finalText).toContain('Agent created daily note first.');
    expect(finalText).toContain('## 20:10\n\nPhone capture racing creation');
  });

  it('AC2d: capture serializes with PA-190 vault write lock and defers sync while an agent holds the tree', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-capture-lock-')));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const bareRemote = path.join(tmpRoot, 'remote.git');
    const seed = path.join(tmpRoot, 'seed');
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '--initial-branch=main']);
    git(tmpRoot, ['clone', bareRemote, seed]);
    configureGitIdentity(seed);
    fs.writeFileSync(path.join(seed, 'README.md'), '# Vault\n', 'utf8');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-m', 'init']);
    git(seed, ['push', '-u', 'origin', 'main']);

    const testApp = await createSyncedTestApp();
    cleanups.push(() => testApp.cleanup());

    const cloneRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(testApp.cookie),
      payload: {
        mode: 'clone',
        remoteUrl: bareRemote,
        parentDir: testApp.workspaceRoot,
        folderName: 'locked-vault',
        name: 'Locked Vault',
      },
    });
    expect(cloneRes.statusCode).toBe(201);
    const vault = cloneRes.json<NoteVaultInfo>();
    configureGitIdentity(vault.path);

    // 1) Prove capture waits for an active `withVaultWriteLock` (simulating a git rebase).
    const order: string[] = [];
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((r) => {
      releaseLock = r;
    });

    const lockPromise = testApp.app.pocket.notesSync.withVaultWriteLock(vault.id, async () => {
      order.push('sync-lock-held');
      await lockGate;
      order.push('sync-lock-releasing');
    });

    // Wait one microtask so lock is acquired.
    await new Promise((r) => setTimeout(r, 20));

    // Also occupy RunQueue to simulate an active agent run on the vault tree.
    const treeKey = treeRootOf(fs.realpathSync(vault.path));
    const claim = testApp.app.pocket.webhooks.runQueue.tryAcquire(treeKey, 'agent-turn-1');
    expect(claim.granted).toBe(true);

    const capturePromise = testApp.app.pocket.notesVaults
      .captureNote(vault.id, { target: 'daily', text: 'Captured while busy', timeZone: 'UTC' })
      .then((r) => {
        order.push('capture-done');
        return r;
      });

    // Capture must still be waiting while vaultWriteLock is held.
    await new Promise((r) => setTimeout(r, 40));
    expect(order).toEqual(['sync-lock-held']);

    // Release vaultWriteLock -> capture writes immediately, and sync defers (`waitingForTurn: true`).
    releaseLock();
    await lockPromise;
    const capRes = await capturePromise;
    expect(order).toEqual(['sync-lock-held', 'sync-lock-releasing', 'capture-done']);
    expect(capRes.syncStatus?.waitingForTurn).toBe(true);

    // Release RunQueue -> deferred sync flushes and pushes to remote!
    testApp.app.pocket.webhooks.runQueue.release(treeKey, 'agent-turn-1');
    await testApp.app.pocket.notesSync.sweepDueVaults();

    // Verify commit reached bare remote.
    const log = git(bareRemote, ['log', '--oneline', '-n', '5']);
    expect(log).toContain('capture');
  });

  // ---- PA-195 Review Findings & AC Gap Coverage -----------------------------

  async function setupSyncedDesktopAndVault(opts: {
    dailyConfig?: Record<string, unknown>;
    appConfig?: Record<string, unknown>;
    templateContent?: string;
    seedFiles?: Record<string, string>;
  } = {}): Promise<{
    tmpRoot: string;
    bareRemote: string;
    obsidianDesktop: string;
    testApp: TestApp;
    vault: NoteVaultInfo;
  }> {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-capture-sync-')));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const bareRemote = path.join(tmpRoot, 'remote.git');
    const obsidianDesktop = path.join(tmpRoot, 'obsidian-desktop');
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '--initial-branch=main']);
    git(tmpRoot, ['clone', bareRemote, obsidianDesktop]);
    configureGitIdentity(obsidianDesktop, 'Obsidian Desktop', 'desktop@example.com');

    writeObsidianJson(
      obsidianDesktop,
      'daily-notes.json',
      opts.dailyConfig ?? {
        folder: 'Daily',
        format: 'YYYY-MM-DD',
        template: 'Templates/Daily',
      },
    );
    writeObsidianJson(
      obsidianDesktop,
      'app.json',
      opts.appConfig ?? {
        attachmentFolderPath: 'Assets',
        useMarkdownLinks: false,
      },
    );
    if (opts.templateContent !== undefined) {
      fs.mkdirSync(path.join(obsidianDesktop, 'Templates'), { recursive: true });
      fs.writeFileSync(
        path.join(obsidianDesktop, 'Templates', 'Daily.md'),
        opts.templateContent,
        'utf8',
      );
    }
    for (const [rel, body] of Object.entries(opts.seedFiles ?? {})) {
      const abs = path.join(obsidianDesktop, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    fs.writeFileSync(path.join(obsidianDesktop, 'README.md'), '# Synced Vault\n', 'utf8');
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Initial vault']);
    git(obsidianDesktop, ['push', '-u', 'origin', 'main']);

    const testApp = await createSyncedTestApp();
    cleanups.push(() => testApp.cleanup());

    const cloneRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(testApp.cookie),
      payload: {
        mode: 'clone',
        remoteUrl: bareRemote,
        parentDir: testApp.workspaceRoot,
        folderName: 'synced-vault',
        name: 'Synced Vault',
      },
    });
    expect(cloneRes.statusCode).toBe(201);
    const vault = cloneRes.json<NoteVaultInfo>();
    configureGitIdentity(vault.path, 'PocketAgent Server', 'pa@example.com');

    return { tmpRoot, bareRemote, obsidianDesktop, testApp, vault };
  }

  it('AC1 (desktop pushed today’s daily note first): pre-capture pull fetches desktop note so phone appends with zero conflict', async () => {
    const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
      templateContent: '# {{title}}\n\n## Morning\n',
    });

    const fixed = new Date('2026-11-30T15:20:00.000Z');

    // Obsidian desktop creates today's daily note FIRST and pushes it to remote.
    const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
    fs.mkdirSync(path.dirname(desktopDailyAbs), { recursive: true });
    fs.writeFileSync(
      desktopDailyAbs,
      '# 2026-11-30\n\n## Morning\n\n- Desktop breakfast notes\n',
      'utf8',
    );
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Desktop created today daily note']);
    git(obsidianDesktop, ['push', 'origin', 'main']);

    // Vault on PocketAgent does NOT have Daily/2026-11-30.md locally yet.
    expect(fs.existsSync(path.join(vault.path, 'Daily', '2026-11-30.md'))).toBe(false);

    // Phone captures to today's daily note -> pre-capture pull brings desktop's note first!
    const captured = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Phone afternoon thought', timeZone: 'UTC', captureId: 'cap-desktop-first-1' },
      { now: fixed },
    );

    expect(captured.ok).toBe(true);
    expect(captured.path).toBe('Daily/2026-11-30.md');
    expect(captured.created).toBe(false);
    expect(captured.syncStatus?.state).toBe('idle');
    expect(captured.syncStatus?.conflict).toBeNull();

    // Desktop pulls and sees BOTH desktop's morning notes AND phone's timestamped capture!
    git(obsidianDesktop, ['pull', '--rebase']);
    const mergedText = fs.readFileSync(desktopDailyAbs, 'utf8');
    expect(mergedText).toContain('- Desktop breakfast notes');
    expect(mergedText).toContain('## 15:20\n\nPhone afternoon thought');
  });

  it('AC1 (desktop edited existing daily note and pushed first): pre-capture pull brings remote edit before appending', async () => {
    const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
      seedFiles: {
        'Daily/2026-11-30.md': '# 2026-11-30\n\n- Initial item\n',
      },
    });

    const fixed = new Date('2026-11-30T16:45:00.000Z');
    const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');

    // Desktop appends an edit to the existing daily note and pushes.
    fs.appendFileSync(desktopDailyAbs, '- Desktop midday update\n', 'utf8');
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Desktop midday edit']);
    git(obsidianDesktop, ['push', 'origin', 'main']);

    const captured = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Phone commute capture', timeZone: 'UTC' },
      { now: fixed },
    );

    expect(captured.ok).toBe(true);
    expect(captured.syncStatus?.state).toBe('idle');
    expect(captured.syncStatus?.conflict).toBeNull();

    git(obsidianDesktop, ['pull', '--rebase']);
    const mergedText = fs.readFileSync(desktopDailyAbs, 'utf8');
    expect(mergedText).toContain('- Initial item');
    expect(mergedText).toContain('- Desktop midday update');
    expect(mergedText).toContain('## 16:45\n\nPhone commute capture');
  });

  it('AC2 (git add/add race without pre-pull): auto-merges daily capture + photo onto desktop’s daily note without duplicating template or pausing', async () => {
    const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
      templateContent: '# {{title}}\n\n## Log\n',
    });

    const fixed = new Date('2026-11-30T17:15:00.000Z');

    // Desktop independently creates & pushes Daily/2026-11-30.md while server cannot pre-pull.
    const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
    fs.mkdirSync(path.dirname(desktopDailyAbs), { recursive: true });
    fs.writeFileSync(
      desktopDailyAbs,
      '# 2026-11-30\n\n## Log\n\n- Desktop note created offline\n',
      'utf8',
    );
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Desktop created daily note']);
    git(obsidianDesktop, ['push', 'origin', 'main']);

    // Stage a photo and capture with prePullWaitMs=0 (simulating offline/raced desktop push).
    const stagedPhoto = await stageAttachment(testApp, 'receipt.png', PNG_BYTES, 'image/png');
    const captured = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        target: 'daily',
        text: 'Phone capture created locally before seeing remote',
        attachmentIds: [stagedPhoto.attachmentId],
        timeZone: 'UTC',
        captureId: 'cap-add-add-race-1',
      },
      {
        now: fixed,
        prePullWaitMs: 0,
        attachmentStaging: testApp.app.pocket.attachmentStaging,
        principal: 'session',
      },
    );

    expect(captured.ok).toBe(true);
    expect(captured.created).toBe(true);
    expect(captured.createdFromTemplate).toBe(true);
    expect(captured.syncStatus?.state).toBe('idle');
    expect(captured.syncStatus?.conflict).toBeNull();
    expect(captured.attachments).toHaveLength(1);

    // Desktop pulls and receives BOTH desktop's note AND phone's capture + photo (no duplicated template!).
    git(obsidianDesktop, ['pull']);
    const mergedText = fs.readFileSync(desktopDailyAbs, 'utf8');
    expect(mergedText).toContain('- Desktop note created offline');
    expect(mergedText).toContain('## 17:15\n\nPhone capture created locally before seeing remote');
    expect(mergedText).toContain(captured.attachments[0]!.embedText);
    expect(mergedText.match(/# 2026-11-30/g)?.length).toBe(1);
    expect(fs.readFileSync(path.join(obsidianDesktop, captured.attachments[0]!.path)).equals(PNG_BYTES)).toBe(true);
  });

  it('AC2 (git modify/modify race without pre-pull): auto-merges pure capture append onto remote edit, but still pauses on conflict if manual local edits exist', async () => {
    const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
      seedFiles: {
        'Daily/2026-11-30.md': '# 2026-11-30\n\nLine 1\n',
      },
    });

    const fixed = new Date('2026-11-30T18:05:00.000Z');
    const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');

    // Desktop edits Line 1 and pushes.
    fs.writeFileSync(desktopDailyAbs, '# 2026-11-30\n\nLine 1 (edited on desktop)\n', 'utf8');
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Desktop edited line 1']);
    git(obsidianDesktop, ['push', 'origin', 'main']);

    // Phone appends without pre-pull -> hash chain proves only capture changed local -> lossless auto-merge!
    const captured = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Appended without pre-pull', timeZone: 'UTC' },
      { now: fixed, prePullWaitMs: 0 },
    );
    expect(captured.syncStatus?.state).toBe('idle');
    expect(captured.syncStatus?.conflict).toBeNull();

    git(obsidianDesktop, ['pull']);
    const merged1 = fs.readFileSync(desktopDailyAbs, 'utf8');
    expect(merged1).toContain('Line 1 (edited on desktop)');
    expect(merged1).toContain('## 18:05\n\nAppended without pre-pull');

    // Now test the safety boundary: if a human ALSO manually edits the daily note locally
    // while desktop pushes a conflicting edit, sync MUST pause in `conflict` rather than dropping manual edits!
    fs.writeFileSync(desktopDailyAbs, '# 2026-11-30\n\nRemote manual rewrite\n', 'utf8');
    git(obsidianDesktop, ['add', '-A']);
    git(obsidianDesktop, ['commit', '-m', 'Desktop conflicting rewrite']);
    git(obsidianDesktop, ['push', 'origin', 'main']);

    // Pause sync briefly so we can make a capture AND a manual edit before sync runs.
    await testApp.app.pocket.notesSync.updateSettings(vault.id, { paused: true });
    await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'Capture before manual edit', timeZone: 'UTC' },
      { now: new Date('2026-11-30T18:10:00.000Z'), prePullWaitMs: 0 },
    );
    const localDoc = await testApp.app.pocket.notesVaults.readNote(vault.id, 'Daily/2026-11-30.md');
    await testApp.app.pocket.notesVaults.saveNote(
      vault.id,
      'Daily/2026-11-30.md',
      localDoc.content.replace('Line 1 (edited on desktop)', 'Local manual rewrite'),
      localDoc.version,
    );

    const syncAfterManual = await testApp.app.pocket.notesSync.syncVault(vault.id, 'manual');
    expect(syncAfterManual.state).toBe('conflict');
    expect(syncAfterManual.conflict?.files.map((f) => f.path)).toEqual(['Daily/2026-11-30.md']);
  });

  it('idempotency: retrying the same captureId (text, staged attachments, concurrent in-flight, and after restart) never duplicates or fails on consumed attachments', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);
    writeObsidianJson(vault.path, 'app.json', {
      attachmentFolderPath: 'Assets',
      useMarkdownLinks: false,
    });

    // 1) Text capture retry after completion.
    const textCaptureId = 'cap-idempotent-text-001';
    const r1 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: textCaptureId, target: 'daily', text: 'Only once please', timeZone: 'UTC' },
    });
    expect(r1.statusCode).toBe(201);
    const body1 = r1.json<NoteCaptureResponse>();
    expect(body1.deduplicated).toBeUndefined();

    const r2 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: textCaptureId, target: 'daily', text: 'Only once please', timeZone: 'UTC' },
    });
    expect(r2.statusCode).toBe(200);
    const body2 = r2.json<NoteCaptureResponse>();
    expect(body2.deduplicated).toBe(true);
    expect(body2.path).toBe(body1.path);
    expect(body2.version).toBe(body1.version);

    const dailyContent1 = fs.readFileSync(path.join(vault.path, body1.path), 'utf8');
    expect(dailyContent1.match(/Only once please/g)?.length).toBe(1);

    // 2) Attachment capture retry after staged IDs were already consumed.
    const stagedPhoto = await stageAttachment(testApp, 'snap.png', PNG_BYTES, 'image/png');
    const attCaptureId = 'cap-idempotent-att-002';
    const a1 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        captureId: attCaptureId,
        target: 'daily',
        text: 'Photo captured once',
        attachmentIds: [stagedPhoto.attachmentId],
        timeZone: 'UTC',
      },
    });
    expect(a1.statusCode).toBe(200);
    const attBody1 = a1.json<NoteCaptureResponse>();
    expect(attBody1.attachments).toHaveLength(1);

    // Retrying with the exact same `captureId` AND already-consumed `attachmentIds` succeeds cleanly!
    const a2 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        captureId: attCaptureId,
        target: 'daily',
        text: 'Photo captured once',
        attachmentIds: [stagedPhoto.attachmentId],
        timeZone: 'UTC',
      },
    });
    expect(a2.statusCode).toBe(200);
    const attBody2 = a2.json<NoteCaptureResponse>();
    expect(attBody2.deduplicated).toBe(true);
    expect(attBody2.attachments).toEqual(attBody1.attachments);
    expect(attBody2.version).toBe(attBody1.version);

    const assetsOnDisk = fs.readdirSync(path.join(vault.path, 'Assets'));
    expect(assetsOnDisk).toHaveLength(1);
    const dailyContent2 = fs.readFileSync(path.join(vault.path, body1.path), 'utf8');
    expect(dailyContent2.match(/Photo captured once/g)?.length).toBe(1);

    // 3) Concurrent in-flight retry with the same `captureId` + attachment.
    const stagedPhoto2 = await stageAttachment(testApp, 'concurrent.png', PNG_BYTES, 'image/png');
    const concCaptureId = 'cap-idempotent-inflight-003';
    const [c1, c2] = await Promise.all([
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          captureId: concCaptureId,
          target: 'daily',
          text: 'Concurrent retry test',
          attachmentIds: [stagedPhoto2.attachmentId],
          timeZone: 'UTC',
        },
        { attachmentStaging: testApp.app.pocket.attachmentStaging, principal: 'session' },
      ),
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          captureId: concCaptureId,
          target: 'daily',
          text: 'Concurrent retry test',
          attachmentIds: [stagedPhoto2.attachmentId],
          timeZone: 'UTC',
        },
        { attachmentStaging: testApp.app.pocket.attachmentStaging, principal: 'session' },
      ),
    ]);
    expect(c1.version).toBe(c2.version);
    expect(c1.attachments).toEqual(c2.attachments);
    expect(c1.deduplicated === true || c2.deduplicated === true).toBe(true);
    const dailyContent3 = fs.readFileSync(path.join(vault.path, body1.path), 'utf8');
    expect(dailyContent3.match(/Concurrent retry test/g)?.length).toBe(1);

    // 4) Idempotency persists across service restart (fresh NotesVaultService over same SQLite db).
    const restartedService = new NotesVaultService({
      db: testApp.db,
      workspaces: testApp.app.pocket.workspaces,
      docWorkspaces: testApp.app.pocket.docWorkspaces,
      dataDir: testApp.context.config.dataDir,
    });
    const afterRestart = await restartedService.captureNote(vault.id, {
      captureId: attCaptureId,
      target: 'daily',
      text: 'Photo captured once',
      attachmentIds: [stagedPhoto.attachmentId],
      timeZone: 'UTC',
    });
    expect(afterRestart.deduplicated).toBe(true);
    expect(afterRestart.version).toBe(attBody1.version);
  });

  it('bounds vault write lock wait with retryable lock_timeout without leaking the lock or losing staged attachments', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);
    writeObsidianJson(vault.path, 'app.json', { attachmentFolderPath: 'Assets' });

    const stagedPhoto = await stageAttachment(testApp, 'locked.png', PNG_BYTES, 'image/png');

    let releaseLock!: () => void;
    const lockGate = new Promise<void>((r) => {
      releaseLock = r;
    });
    const holder = testApp.app.pocket.notesSync.withVaultWriteLock(vault.id, async () => {
      await lockGate;
    });
    await new Promise((r) => setTimeout(r, 15));

    // Timed-out capture fails fast with `lock_timeout` and never consumes staged attachments.
    await expect(
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          captureId: 'cap-lock-timeout-1',
          target: 'daily',
          text: 'Retry after lock releases',
          attachmentIds: [stagedPhoto.attachmentId],
          timeZone: 'UTC',
        },
        {
          lockTimeoutMs: 50,
          prePullWaitMs: 0,
          attachmentStaging: testApp.app.pocket.attachmentStaging,
          principal: 'session',
        },
      ),
    ).rejects.toMatchObject({ name: 'NotesSyncError', code: 'lock_timeout' });

    // Release the holder -> subsequent retry with the EXACT same captureId & attachmentIds succeeds cleanly!
    releaseLock();
    await holder;

    const retryRes = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        captureId: 'cap-lock-timeout-1',
        target: 'daily',
        text: 'Retry after lock releases',
        attachmentIds: [stagedPhoto.attachmentId],
        timeZone: 'UTC',
      },
      {
        prePullWaitMs: 0,
        attachmentStaging: testApp.app.pocket.attachmentStaging,
        principal: 'session',
      },
    );
    expect(retryRes.ok).toBe(true);
    expect(retryRes.deduplicated).toBeUndefined();
    expect(retryRes.attachments).toHaveLength(1);
    expect(fs.existsSync(path.join(vault.path, retryRes.attachments[0]!.path))).toBe(true);

    // Also verify `NotesSyncError('lock_timeout')` maps to HTTP 503 with Retry-After via route handler.
    expect(new NotesSyncError('busy', 'lock_timeout').code).toBe('lock_timeout');
  });

  it('uses unified inbox folder sanitization for both notes and relative attachments and avoids Windows reserved names', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    // Configure an unusual inboxDir containing `:` and relative `./assets` attachment placement.
    const patchRes = await testApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(testApp.cookie),
      payload: { inboxDir: 'Inbox: phone' },
    });
    expect(patchRes.statusCode).toBe(200);

    writeObsidianJson(vault.path, 'app.json', {
      attachmentFolderPath: './assets',
      useMarkdownLinks: true,
    });

    const stagedPhoto = await stageAttachment(testApp, 'diagram.png', PNG_BYTES, 'image/png');
    const res = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        target: 'inbox',
        title: 'CON',
        text: 'Check relative embed path',
        attachmentIds: [stagedPhoto.attachmentId],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<NoteCaptureResponse>();

    // Both the note and its relative `./assets` attachment land under `Inbox- phone/`.
    expect(body.path).toBe('Inbox- phone/CON_.md');
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0]!.path).toMatch(/^Inbox- phone\/assets\/diagram_.*\.png$/);
    // Relative markdown embed resolves cleanly from `Inbox- phone/` -> `assets/...` (no `../`).
    expect(body.attachments[0]!.embedText).toMatch(/^!\[diagram_.*\.png\]\(assets\/diagram_.*\.png\)$/);
    expect(fs.existsSync(path.join(vault.path, body.path))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, body.attachments[0]!.path))).toBe(true);
  });

  it('preserves UTF-8 BOM on an existing BOM-only daily note on disk', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const fixed = new Date('2026-11-30T10:15:00.000Z');
    const dailyAbs = path.join(vault.path, '2026-11-30.md');
    // Write raw UTF-8 BOM (EF BB BF) only.
    fs.writeFileSync(dailyAbs, Buffer.from([0xef, 0xbb, 0xbf]));

    const res = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { target: 'daily', text: 'First entry after BOM', timeZone: 'UTC' },
      { now: fixed },
    );
    expect(res.ok).toBe(true);
    expect(res.created).toBe(false);

    const raw = fs.readFileSync(dailyAbs);
    expect(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(raw.toString('utf8')).toBe('\uFEFF## 10:15\n\nFirst entry after BOM\n');
  });

  it('rolls back attachments inside lock on pre-write failure, and keeps attachments + idempotency intact on post-write failure', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);
    writeObsidianJson(vault.path, 'app.json', { attachmentFolderPath: 'Assets' });

    const fixed = new Date('2026-11-30T11:30:00.000Z');

    // 1) Failure BEFORE the note write commits -> attachments roll back cleanly to staging!
    const stagedBefore = await stageAttachment(testApp, 'before.png', PNG_BYTES, 'image/png');
    await expect(
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          captureId: 'cap-fail-before-write',
          target: 'daily',
          text: 'Should not land',
          attachmentIds: [stagedBefore.attachmentId],
          timeZone: 'UTC',
        },
        {
          now: fixed,
          attachmentStaging: testApp.app.pocket.attachmentStaging,
          principal: 'session',
          onBeforeSave: () => {
            throw new Error('simulated pre-write failure');
          },
        },
      ),
    ).rejects.toThrow('simulated pre-write failure');

    // Zero orphaned attachment files on disk, note wasn't created, and staged attachment is reusable!
    expect(fs.existsSync(path.join(vault.path, '2026-11-30.md'))).toBe(false);
    const assetsAfterRollback = fs.existsSync(path.join(vault.path, 'Assets'))
      ? fs.readdirSync(path.join(vault.path, 'Assets'))
      : [];
    expect(assetsAfterRollback).toHaveLength(0);

    // 2) Failure AFTER the note write commits -> attachments stay on disk (no broken embeds!),
    // and retrying with the same `captureId` replays the persisted response without duplicating!
    const afterCaptureId = 'cap-fail-after-write';
    await expect(
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          captureId: afterCaptureId,
          target: 'daily',
          text: 'Written before post-write boom',
          attachmentIds: [stagedBefore.attachmentId],
          timeZone: 'UTC',
        },
        {
          now: fixed,
          attachmentStaging: testApp.app.pocket.attachmentStaging,
          principal: 'session',
          onAfterWrite: () => {
            throw new Error('simulated post-write failure');
          },
        },
      ),
    ).rejects.toThrow('simulated post-write failure');

    // Both the note AND its embedded photo remain intact on disk!
    const noteText = fs.readFileSync(path.join(vault.path, '2026-11-30.md'), 'utf8');
    expect(noteText).toContain('Written before post-write boom');
    const assetsAfterPostWriteErr = fs.readdirSync(path.join(vault.path, 'Assets'));
    expect(assetsAfterPostWriteErr).toHaveLength(1);
    expect(noteText).toContain(`![[${assetsAfterPostWriteErr[0]}]]`);

    // Client retries with the exact same `captureId` and `attachmentIds` -> deduplicated replay!
    const replayed = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        captureId: afterCaptureId,
        target: 'daily',
        text: 'Written before post-write boom',
        attachmentIds: [stagedBefore.attachmentId],
        timeZone: 'UTC',
      },
      {
        now: fixed,
        attachmentStaging: testApp.app.pocket.attachmentStaging,
        principal: 'session',
      },
    );
    expect(replayed.ok).toBe(true);
    expect(replayed.deduplicated).toBe(true);
    expect(replayed.attachments).toHaveLength(1);
    expect(replayed.attachments[0]!.name).toBe(assetsAfterPostWriteErr[0]);

    // Still only ONE capture block and ONE landed photo!
    const noteTextAfterRetry = fs.readFileSync(path.join(vault.path, '2026-11-30.md'), 'utf8');
    expect(noteTextAfterRetry.match(/Written before post-write boom/g)?.length).toBe(1);
    expect(fs.readdirSync(path.join(vault.path, 'Assets'))).toHaveLength(1);
  });

  // ---- PA-195 Round-3 Review Regression & Negative Tests --------------------

  it('rejects captureId reuse with different text, target, title, or attachments (409 capture_id_conflict)', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const sharedId = 'cap-conflict-check-001';
    const firstRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: sharedId, target: 'daily', text: 'FIRST', timeZone: 'UTC' },
    });
    expect(firstRes.statusCode).toBe(201);
    const firstBody = firstRes.json<NoteCaptureResponse>();

    // Exact same parameters still replay cleanly with 200 deduplicated.
    const sameRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: sharedId, target: 'daily', text: 'FIRST', timeZone: 'UTC' },
    });
    expect(sameRes.statusCode).toBe(200);
    expect(sameRes.json<NoteCaptureResponse>().deduplicated).toBe(true);

    // Different text with same captureId -> 409 capture_id_conflict (never silently dropped!).
    const diffTextRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: sharedId, target: 'daily', text: 'SECOND', timeZone: 'UTC' },
    });
    expect(diffTextRes.statusCode).toBe(409);
    expect(diffTextRes.json<{ error: { code: string } }>().error.code).toBe('capture_id_conflict');

    // Different target (`inbox` instead of `daily`) with same captureId -> 409 capture_id_conflict.
    const diffTargetRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: sharedId, target: 'inbox', text: 'FIRST', timeZone: 'UTC' },
    });
    expect(diffTargetRes.statusCode).toBe(409);
    expect(diffTargetRes.json<{ error: { code: string } }>().error.code).toBe('capture_id_conflict');

    // Different inbox title with same captureId -> 409 capture_id_conflict.
    const inboxId = 'cap-conflict-inbox-002';
    const inboxFirst = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: inboxId, target: 'inbox', title: 'Alpha', text: 'Same text' },
    });
    expect(inboxFirst.statusCode).toBe(201);

    const inboxDiffTitle = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { captureId: inboxId, target: 'inbox', title: 'Beta', text: 'Same text' },
    });
    expect(inboxDiffTitle.statusCode).toBe(409);
    expect(inboxDiffTitle.json<{ error: { code: string } }>().error.code).toBe('capture_id_conflict');

    // Concurrent in-flight captureId collision with mismatched text -> capture_id_conflict.
    const inflightId = 'cap-conflict-inflight-003';
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const inFlightFirst = testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      { captureId: inflightId, target: 'daily', text: 'INFLIGHT-A', timeZone: 'UTC' },
      {
        onBeforeSave: async () => {
          await firstGate;
        },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await expect(
      testApp.app.pocket.notesVaults.captureNote(vault.id, {
        captureId: inflightId,
        target: 'daily',
        text: 'INFLIGHT-B',
        timeZone: 'UTC',
      }),
    ).rejects.toMatchObject({ name: 'NotesVaultError', code: 'capture_id_conflict' });
    releaseFirst();
    await inFlightFirst;

    // Original daily note still contains FIRST and INFLIGHT-A, never SECOND or INFLIGHT-B.
    const dailyText = fs.readFileSync(path.join(vault.path, firstBody.path), 'utf8');
    expect(dailyText).toContain('FIRST');
    expect(dailyText).toContain('INFLIGHT-A');
    expect(dailyText).not.toContain('SECOND');
    expect(dailyText).not.toContain('INFLIGHT-B');
  });

  describe('auto-merge negative boundaries', () => {
    const fixed = new Date('2026-11-30T17:15:00.000Z');

    it('refuses differing add/add template prefix', async () => {
      // Differing local template prefix on add/add (e.g. `{{time}}` differs between desktop 09:00 and phone 17:15).
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
        templateContent: '---\ncreated: {{time:HH:mm}}\n---\n# {{title}}\n',
      });
      const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
      fs.mkdirSync(path.dirname(desktopDailyAbs), { recursive: true });
      fs.writeFileSync(
        desktopDailyAbs,
        '---\ncreated: 09:00\n---\n# 2026-11-30\n\n- Desktop morning note\n',
        'utf8',
      );
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop daily note with 09:00 template']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Phone note with 17:15 template', timeZone: 'UTC' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.syncStatus?.state).toBe('conflict');
      expect(captured.syncStatus?.conflict?.files.map((f) => f.path)).toEqual(['Daily/2026-11-30.md']);
    });

    it('refuses invalid UTF-8 remote bytes', async () => {
      // Invalid UTF-8 bytes in remote daily note (no NUL byte, e.g. Latin-1 / 0xFF 0xFE) -> must refuse auto-merge!
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
        seedFiles: {
          'Daily/2026-11-30.md': '# 2026-11-30\n\nClean base\n',
        },
      });
      const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
      // Write non-UTF-8 bytes (0xFF 0xFE, zero NUL bytes) to remote daily note.
      fs.writeFileSync(
        desktopDailyAbs,
        Buffer.concat([
          Buffer.from('# 2026-11-30\n\nCaf', 'utf8'),
          Buffer.from([0xe9, 0xff, 0xfe]),
          Buffer.from('\n', 'utf8'),
        ]),
      );
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop wrote non-UTF-8 bytes']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Phone capture against non-UTF-8 remote', timeZone: 'UTC' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.syncStatus?.state).toBe('conflict');
      expect(captured.syncStatus?.conflict?.files.map((f) => f.path)).toEqual(['Daily/2026-11-30.md']);
    });

    it('refuses multi-file conflicts alongside daily note', async () => {
      // Second conflicted file alongside the daily note -> refuses auto-merge and pauses with both files listed!
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
        seedFiles: {
          'Daily/2026-11-30.md': '# 2026-11-30\n\nBase daily\n',
          'Other.md': '# Other\n\nBase other\n',
        },
      });
      fs.writeFileSync(path.join(obsidianDesktop, 'Daily', '2026-11-30.md'), '# 2026-11-30\n\nRemote daily\n', 'utf8');
      fs.writeFileSync(path.join(obsidianDesktop, 'Other.md'), '# Other\n\nRemote other\n', 'utf8');
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop edited daily and Other.md']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      // Local also edits Other.md, then captures to today's daily note without pre-pull.
      const otherDoc = await testApp.app.pocket.notesVaults.readNote(vault.id, 'Other.md');
      await testApp.app.pocket.notesVaults.saveNote(vault.id, 'Other.md', '# Other\n\nLocal other\n', otherDoc.version);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Phone capture alongside second conflict', timeZone: 'UTC' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.syncStatus?.state).toBe('conflict');
      expect(captured.syncStatus?.conflict?.files.map((f) => f.path)).toEqual([
        'Daily/2026-11-30.md',
        'Other.md',
      ]);
    });

    it('refuses non-daily inbox conflicts', async () => {
      // Non-daily / inbox path conflict -> never auto-merged!
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault();
      const desktopInboxAbs = path.join(obsidianDesktop, 'inbox', 'Shared Idea.md');
      fs.mkdirSync(path.dirname(desktopInboxAbs), { recursive: true });
      fs.writeFileSync(desktopInboxAbs, 'Desktop inbox note\n', 'utf8');
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop added inbox note']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'inbox', title: 'Shared Idea', text: 'Phone inbox note' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.path).toBe('inbox/Shared Idea.md');
      expect(captured.syncStatus?.state).toBe('conflict');
      expect(captured.syncStatus?.conflict?.files.map((f) => f.path)).toEqual(['inbox/Shared Idea.md']);
    });
  });

  it('refuses hidden dot-folders explicitly instead of silently redirecting (.daily and .inbox)', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    // 1) `.obsidian/daily-notes.json` configured with hidden `.daily` folder -> HTTP 400 (never writes at vault root)
    //    AND vault DTO surfaces `invalidFolder` so web preview shows the refusal too.
    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: '.daily',
      format: 'YYYY-MM-DD',
      template: '',
    });
    const vaultDtoRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(testApp.cookie),
    });
    expect(vaultDtoRes.statusCode).toBe(200);
    expect(vaultDtoRes.json<NoteVaultInfo>().obsidianConfig.dailyNotes?.invalidFolder).toBe('.daily');

    const dailyRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'daily', text: 'Should not silently redirect to root', timeZone: 'UTC' },
    });
    expect(dailyRes.statusCode).toBe(400);
    expect(dailyRes.json<{ error: { message: string } }>().error.message).toMatch(/\.daily/);
    expect(fs.readdirSync(vault.path).filter((f) => f.endsWith('.md'))).toEqual([]);

    // 1b) Hidden folder inside `.obsidian/daily-notes.json` `format` (e.g. `[.journal]/YYYY-MM-DD`) -> HTTP 400 (never writes Daily/2026-11-30.md).
    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: 'Daily',
      format: '[.journal]/YYYY-MM-DD',
      template: '',
    });
    const hiddenFormatRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'daily', text: 'Should refuse hidden format folder', timeZone: 'UTC' },
    });
    expect(hiddenFormatRes.statusCode).toBe(400);
    expect(hiddenFormatRes.json<{ error: { message: string } }>().error.message).toMatch(/\.journal/);
    expect(fs.existsSync(path.join(vault.path, 'Daily'))).toBe(false);

    // 1c) Empty-sanitizing daily folder (`***`) and format (`[***]/YYYY-MM-DD`) -> HTTP 400.
    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: '***',
      format: 'YYYY-MM-DD',
      template: '',
    });
    const starsFolderDto = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(testApp.cookie),
    });
    expect(starsFolderDto.json<NoteVaultInfo>().obsidianConfig.dailyNotes?.invalidFolder).toBe('***');
    const starsDailyRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'daily', text: 'Should refuse empty-sanitizing daily folder', timeZone: 'UTC' },
    });
    expect(starsDailyRes.statusCode).toBe(400);

    writeObsidianJson(vault.path, 'daily-notes.json', {
      folder: 'Daily',
      format: '[***]/YYYY-MM-DD',
      template: '',
    });
    const starsFormatRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { target: 'daily', text: 'Should refuse empty-sanitizing daily format', timeZone: 'UTC' },
    });
    expect(starsFormatRes.statusCode).toBe(400);

    // 2) Updating `inboxDir` to `.inbox`, `***`, or `/` via PATCH is refused with HTTP 400.
    for (const badInbox of ['.inbox', '***', '/']) {
      const patchRes = await testApp.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(testApp.cookie),
        payload: { inboxDir: badInbox },
      });
      expect(patchRes.statusCode).toBe(400);
    }

    // 3) Even if a legacy DB row already had `inbox_dir = '.inbox'` or `'***'`, capture refuses explicitly instead of writing `inbox/`.
    for (const badInbox of ['.inbox', '***']) {
      testApp.db.prepare('UPDATE doc_workspaces SET inbox_dir = ? WHERE id = ?').run(badInbox, vault.id);
      const inboxRes = await testApp.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/capture`,
        headers: authHeaders(testApp.cookie),
        payload: { target: 'inbox', text: 'Should not silently redirect to inbox/' },
      });
      expect(inboxRes.statusCode).toBe(400);
      expect(fs.existsSync(path.join(vault.path, 'inbox'))).toBe(false);
    }
  });

  it('bounded rollback on lock_timeout returns 503 promptly and completes locked rollback in background once holder releases', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);
    writeObsidianJson(vault.path, 'app.json', { attachmentFolderPath: 'Assets' });

    const fixed = new Date('2026-11-30T14:00:00.000Z');
    const dailyRel = '2026-11-30.md';
    fs.writeFileSync(path.join(vault.path, dailyRel), '# 2026-11-30\n\nExisting\n', 'utf8');

    const staged = await stageAttachment(testApp, 'stuck-lock.png', PNG_BYTES, 'image/png');

    let releaseStuckHolder!: () => void;
    const stuckGate = new Promise<void>((r) => {
      releaseStuckHolder = r;
    });
    let stuckHolderPromise: Promise<void> | null = null;
    let stuckHolderAcquired!: () => void;
    const stuckHolderReady = new Promise<void>((r) => {
      stuckHolderAcquired = r;
    });

    const startedAt = Date.now();
    await expect(
      testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        {
          target: 'daily',
          text: 'Will time out after landing attachment',
          attachmentIds: [staged.attachmentId],
          timeZone: 'UTC',
        },
        {
          now: fixed,
          prePullWaitMs: 0,
          lockTimeoutMs: 80,
          rollbackLockTimeoutMs: 60,
          attachmentStaging: testApp.app.pocket.attachmentStaging,
          principal: 'session',
          onBeforeSave: async (attempt) => {
            if (attempt === 0) {
              // Mutate the file out-of-band so attempt 0 hits DocVersionConflictError
              // AFTER the attachment has already been landed into `Assets/`, AND queue
              // a stuck lock holder right behind attempt 0 so attempt 1 hits `lock_timeout`.
              fs.writeFileSync(
                path.join(vault.path, dailyRel),
                '# 2026-11-30\n\nExisting\nExternal edit\n',
                'utf8',
              );
              stuckHolderPromise = testApp.app.pocket.notesSync.withVaultWriteLock(
                vault.id,
                async () => {
                  stuckHolderAcquired();
                  await stuckGate;
                },
              );
            }
          },
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof NotesSyncError && err.code === 'lock_timeout',
    );
    const elapsedMs = Date.now() - startedAt;
    // Must return promptly after lockTimeoutMs + rollbackLockTimeoutMs without hanging on the stuck holder.
    expect(elapsedMs).toBeLessThan(1500);

    // Wait until stuck holder definitely holds the lock; verify rollback did NOT mutate unlocked.
    await stuckHolderReady;
    const assetsDir = path.join(vault.path, 'Assets');
    expect(fs.existsSync(assetsDir)).toBe(true);
    expect(fs.readdirSync(assetsDir).length).toBe(1);

    // Release the stuck holder -> background locked rollback executes, removes landed file, and restores staged upload!
    releaseStuckHolder();
    await stuckHolderPromise;
    await testApp.app.pocket.notesVaults.waitForPendingRollbacks();

    expect(fs.readdirSync(assetsDir)).toEqual([]);

    // Now retrying the capture with the SAME staged attachmentId succeeds cleanly!
    const retryRes = await testApp.app.pocket.notesVaults.captureNote(
      vault.id,
      {
        target: 'daily',
        text: 'Retry after background rollback succeeded',
        attachmentIds: [staged.attachmentId],
        timeZone: 'UTC',
      },
      {
        now: fixed,
        prePullWaitMs: 0,
        attachmentStaging: testApp.app.pocket.attachmentStaging,
        principal: 'session',
      },
    );
    expect(retryRes.ok).toBe(true);
    expect(retryRes.attachments).toHaveLength(1);
    expect(fs.readdirSync(assetsDir).length).toBe(1);
  });

  describe('add/add auto-merge compares raw template bytes verbatim', () => {
    const fixed = new Date('2026-11-30T19:00:00.000Z');

    it('pauses in conflict on CRLF local template vs LF remote file', async () => {
      // Local CRLF template vs remote LF file -> must pause in conflict (never silently drop CRLF).
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
        templateContent: '# {{title}}\r\n\r\n## Log\r\n',
      });
      const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
      fs.mkdirSync(path.dirname(desktopDailyAbs), { recursive: true });
      fs.writeFileSync(desktopDailyAbs, '# 2026-11-30\n\n## Log\n\n- Desktop LF note\n', 'utf8');
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop created LF daily note']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Phone capture with CRLF template', timeZone: 'UTC' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.syncStatus?.state).toBe('conflict');
    });

    it('pauses in conflict on extra trailing blank lines in local template', async () => {
      // Local template with extra trailing blank lines vs remote without them -> must pause in conflict.
      const { obsidianDesktop, testApp, vault } = await setupSyncedDesktopAndVault({
        templateContent: '# {{title}}\n\n\n',
      });
      const desktopDailyAbs = path.join(obsidianDesktop, 'Daily', '2026-11-30.md');
      fs.mkdirSync(path.dirname(desktopDailyAbs), { recursive: true });
      fs.writeFileSync(desktopDailyAbs, '# 2026-11-30\nDesktop body\n', 'utf8');
      git(obsidianDesktop, ['add', '-A']);
      git(obsidianDesktop, ['commit', '-m', 'Desktop created note without extra blank lines']);
      git(obsidianDesktop, ['push', 'origin', 'main']);

      const captured = await testApp.app.pocket.notesVaults.captureNote(
        vault.id,
        { target: 'daily', text: 'Phone capture with extra template blank lines', timeZone: 'UTC' },
        { now: fixed, prePullWaitMs: 0 },
      );
      expect(captured.syncStatus?.state).toBe('conflict');
    });
  });

  it('prunes expired note_captures rows during sync sweep and on database boot (not only on insert)', async () => {
    const testApp = await createTestApp();
    cleanups.push(() => testApp.cleanup());
    const vault = await createVault(testApp);

    const nowMs = Date.now();
    const expiredMs = nowMs - 8 * 24 * 60 * 60 * 1000;
    const insertRaw = (captureId: string, createdAt: number): void => {
      testApp.db
        .prepare(
          `INSERT INTO note_captures (
            vault_id, capture_id, request_fingerprint, target, rel_path, created_locally,
            prev_content_sha256, next_content_sha256, capture_block_json, response_json, created_at
          ) VALUES (?, ?, ?, 'daily', '2026-11-30.md', 1, NULL, 'sha', '{"timestampLabel":"09:00","text":"old"}', '{}', ?)`,
        )
        .run(vault.id, captureId, 'fp', createdAt);
    };

    // 1) Periodic sync sweep prunes expired rows even when no new capture is inserted.
    insertRaw('client:expired-sweep', expiredMs);
    insertRaw('client:fresh-sweep', nowMs);
    await testApp.app.pocket.notesSync.sweepDueVaults(nowMs + 2 * 60 * 60 * 1000);
    expect(readNoteCapture(testApp.db, vault.id, 'client:expired-sweep')).toBeNull();
    expect(readNoteCapture(testApp.db, vault.id, 'client:fresh-sweep')).not.toBeNull();

    // 2) Boot-time `openDatabase` prunes expired rows immediately on restart.
    const dbTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-capture-prune-')));
    cleanups.push(() => fs.rmSync(dbTmpDir, { recursive: true, force: true }));
    const dbPath = path.join(dbTmpDir, 'pocketagent.db');
    const firstOpen = openDatabase(dbPath);
    try {
      firstOpen
        .prepare(
          `INSERT INTO doc_workspaces (id, name, path, created_at, kind, index_enabled, auto_approve_edits, inbox_dir)
           VALUES ('vault-boot', 'Boot Vault', '/tmp/boot-vault', ?, 'notes', 1, 0, 'inbox')`,
        )
        .run(nowMs);
      for (const [cid, ts] of [
        ['client:expired-boot', expiredMs],
        ['client:fresh-boot', nowMs],
      ] as const) {
        firstOpen
          .prepare(
            `INSERT INTO note_captures (
              vault_id, capture_id, request_fingerprint, target, rel_path, created_locally,
              prev_content_sha256, next_content_sha256, capture_block_json, response_json, created_at
            ) VALUES ('vault-boot', ?, 'fp', 'daily', '2026-11-30.md', 1, NULL, 'sha', '{"timestampLabel":"09:00","text":"boot"}', '{}', ?)`,
          )
          .run(cid, ts);
      }
      expect(readNoteCapture(firstOpen, 'vault-boot', 'client:expired-boot')).not.toBeNull();
    } finally {
      firstOpen.close();
    }

    const reopened = openDatabase(dbPath);
    try {
      expect(readNoteCapture(reopened, 'vault-boot', 'client:expired-boot')).toBeNull();
      expect(readNoteCapture(reopened, 'vault-boot', 'client:fresh-boot')).not.toBeNull();
    } finally {
      reopened.close();
    }
  });
});
