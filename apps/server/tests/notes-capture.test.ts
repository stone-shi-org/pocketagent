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
import { treeRootOf } from '../src/git/worktree-paths.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/** Minimal valid 1×1 transparent PNG. */
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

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
    cleanups.push(() => new Promise<void>((resolve) => stubServer.close(() => resolve())));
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

    const testApp = await createTestApp();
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

    const testApp = await createTestApp();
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
});
