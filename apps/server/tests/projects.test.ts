import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueuedRunSummary, SessionInfo } from '@pocketagent/protocol';
import { ProjectService, findMainRepoCwd, readGitBranch, readGitCommit } from '../src/projects/index.js';
import { ConversationStore, encodeProjectDir } from '../src/conversations/index.js';
import { AgyTranscriptStore } from '../src/conversations/agy.js';
import { PiTranscriptStore } from '../src/conversations/pi.js';
import { hideChat, openDatabase, readHiddenChats } from '../src/db/index.js';
import { WorkspaceRegistry } from '../src/workspaces/index.js';
import { createTestApp, makeWorkspace, waitFor, TEST_AGENT_ID, type TestApp } from './helpers.js';

const OPENCODE_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-opencode-server.mjs',
);
const CODEX_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-codex-app-server.mjs',
);

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'sess-1',
    title: 'A session',
    // Deliberately *not* `shell`: a shell session belongs to the "Shell"
    // category, not to a project folder (PA-25), so the generic fixture for
    // "some chat in a directory" has to be some other agent. Tests that want
    // a shell say so explicitly.
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    cwd: '/w',
    workspaceLabel: 'w',
    status: 'running',
    busy: false,
    busySince: null,
    cols: 80,
    rows: 24,
    pid: 1,
    exitCode: null,
    exitSignal: null,
    createdAt: 1000,
    startedAt: 1000,
    endedAt: null,
    lastActivityAt: null,
    attachedClients: 0,
    epoch: 'e',
    backend: 'direct',
    transport: 'terminal',
    agentSessionId: null,
    durable: false,
    adopted: false,
    adoptTargetId: null,
    skipPermissionsEnabled: false,
    rateLimit: null,
    ...overrides,
  };
}

describe('readGitBranch', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-'));
    fs.mkdirSync(path.join(dir, '.git'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads the branch from .git/HEAD without running git', async () => {
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/thing\n');
    expect(await readGitBranch(dir)).toBe('feature/thing');
  });

  it('reports no branch on a detached HEAD rather than a commit hash', async () => {
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), '9f3c1a2b3c4d5e6f\n');
    expect(await readGitBranch(dir)).toBeNull();
  });

  it('reports no branch outside a repository', async () => {
    expect(await readGitBranch('/tmp')).toBeNull();
  });

  it('follows a worktree .git file to find the branch', async () => {
    // A real `git worktree add` leaves `.git` as a *file* containing
    // `gitdir: <path>`, pointing at a directory under the main repo's
    // `.git/worktrees/<name>` that holds this worktree's own HEAD.
    const gitDir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-wt-'));
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature/wt\n');
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
    try {
      expect(await readGitBranch(dir)).toBe('feature/wt');
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });
});

describe('readGitCommit', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-commit-'));
    fs.mkdirSync(path.join(dir, '.git'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads the commit from detached .git/HEAD without running git', async () => {
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), '9f3c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f\n');
    expect(await readGitCommit(dir)).toBe('9f3c1a2');
  });

  it('reads the commit from loose ref', async () => {
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/thing\n');
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads', 'feature'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.git', 'refs', 'heads', 'feature', 'thing'),
      '1234567890abcdef1234567890abcdef12345678\n',
    );
    expect(await readGitCommit(dir)).toBe('1234567');
  });

  it('reads the commit from packed-refs', async () => {
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(
      path.join(dir, '.git', 'packed-refs'),
      '# pack-refs with: peeled-tags fully-peeled sorted \nabcdef1234567890abcdef1234567890abcdef12 refs/heads/main\n',
    );
    expect(await readGitCommit(dir)).toBe('abcdef1');
  });

  it('reports null outside a repository', async () => {
    expect(await readGitCommit('/tmp')).toBeNull();
  });

  it('follows a worktree .git file to find the commit in commonDir', async () => {
    const mainDir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-main-'));
    fs.mkdirSync(path.join(mainDir, '.git', 'worktrees', 'wt'), { recursive: true });
    fs.writeFileSync(path.join(mainDir, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/feature/wt\n');
    fs.writeFileSync(path.join(mainDir, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    fs.mkdirSync(path.join(mainDir, '.git', 'refs', 'heads', 'feature'), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, '.git', 'refs', 'heads', 'feature', 'wt'),
      'fedcba0987654321fedcba0987654321fedcba09\n',
    );

    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(mainDir, '.git', 'worktrees', 'wt')}\n`);

    try {
      expect(await readGitCommit(dir)).toBe('fedcba0');
    } finally {
      fs.rmSync(mainDir, { recursive: true, force: true });
    }
  });
});

describe('findMainRepoCwd', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports no main checkout for an ordinary repo', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    expect(await findMainRepoCwd(dir)).toBeNull();
  });

  it('reports no main checkout outside a repository', async () => {
    expect(await findMainRepoCwd('/tmp')).toBeNull();
  });

  it('resolves a linked worktree back to its main checkout', async () => {
    // Shape a real `git worktree add` leaves behind: `<main>/.git/worktrees/<name>`.
    const main = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-main-'));
    const gitDir = path.join(main, '.git', 'worktrees', 'feature-x');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
    try {
      expect(await findMainRepoCwd(dir)).toBe(main);
    } finally {
      fs.rmSync(main, { recursive: true, force: true });
    }
  });

  it('does not mistake a submodule for a worktree', async () => {
    // A submodule uses the same `gitdir:` indirection, but its target lives
    // under `.git/modules/<name>` rather than `.git/worktrees/<name>` — that
    // segment is what tells the two apart.
    const superproject = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-super-'));
    const gitDir = path.join(superproject, '.git', 'modules', 'lib');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
    try {
      expect(await findMainRepoCwd(dir)).toBeNull();
    } finally {
      fs.rmSync(superproject, { recursive: true, force: true });
    }
  });

  it('resolves a deleted worktree path under .worktrees back to its main checkout', async () => {
    const main = fs.realpathSync(fs.mkdtempSync('/tmp/pa-git-main-'));
    fs.mkdirSync(path.join(main, '.git'));
    const deletedWtPath = path.join(main, '.worktrees', 'deleted-branch');
    try {
      expect(await findMainRepoCwd(deletedWtPath)).toBe(main);
    } finally {
      fs.rmSync(main, { recursive: true, force: true });
    }
  });
});

describe('ProjectService', () => {
  let ws: ReturnType<typeof makeWorkspace>;
  let projectsDir: string;
  let service: ProjectService;
  let db: ReturnType<typeof openDatabase>;
  let workspaces: WorkspaceRegistry;

  const writeTranscript = (cwd: string, id: string, title: string): void => {
    const dir = path.join(projectsDir, encodeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${id}.jsonl`),
      [
        { type: 'user', sessionId: id, cwd, message: { content: title } },
        { type: 'assistant', sessionId: id },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n'),
    );
  };

  beforeEach(() => {
    ws = makeWorkspace();
    projectsDir = fs.realpathSync(fs.mkdtempSync('/tmp/pa-proj-'));
    workspaces = new WorkspaceRegistry([ws.root]);
    db = openDatabase(':memory:');
    service = new ProjectService({
      workspaces,
      conversations: new ConversationStore({
        projectsDir,
        workspaces,
        listRunningCwds: async () => [],
      }),
      db,
      version: '9.9.9',
      hostname: 'workbench-01.internal.example.com',
    });
  });
  afterEach(() => {
    db.close();
    ws.cleanup();
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });

  it('identifies the host by its short name', () => {
    const host = service.host();
    expect(host.name).toBe('workbench-01');
    expect(host.version).toBe('9.9.9');
    expect(host.online).toBe(true);
  });

  it('gives the host an id that survives a restart', () => {
    expect(service.host().id).toBe(service.host().id);
    expect(service.host().id).not.toBe('');
  });

  it('omits the running-session count when no counter was wired in (PA-67)', () => {
    // Absent means "this host does not report it", which the multi-host rail
    // shows as no count. Reporting zero instead would claim nothing is running
    // on a machine nobody asked.
    expect(service.host().runningSessions).toBeUndefined();
  });

  it('reports the live session count when one is available (PA-67)', () => {
    const counted = new ProjectService({
      workspaces,
      conversations: new ConversationStore({
        projectsDir,
        workspaces,
        listRunningCwds: async () => [],
      }),
      db,
      version: '9.9.9',
      hostname: 'workbench-01.internal.example.com',
      getRunningSessions: () => 3,
    });
    // Feeds `HostInfo.runningSessions`, which is what lets a *collapsed* host
    // group's heading say "3 running" on one cheap status request instead of
    // the full project-list poll.
    expect(counted.host().runningSessions).toBe(3);
  });

  it('groups chats under the directory they happened in', async () => {
    const other = path.join(ws.root, 'other');
    fs.mkdirSync(other);
    const projects = await service.list([
      makeSession({ id: 'a', cwd: ws.project }),
      makeSession({ id: 'b', cwd: other }),
    ]);

    expect(projects.find((p) => p.name === 'project')?.chats.map((c) => c.id)).toEqual(['a']);
    expect(projects.find((p) => p.name === 'other')?.chats.map((c) => c.id)).toEqual(['b']);
  });

  it('shows a live session and a past conversation side by side', async () => {
    writeTranscript(ws.project, 'conv-old', 'An older question');
    const [project] = await service.list([
      makeSession({ id: 'live', cwd: ws.project, lastActivityAt: 9_000_000_000_000 }),
    ]);

    expect(project?.chats.map((c) => c.id)).toEqual(['live', 'conv-old']);
    expect(project?.chats[0]).toMatchObject({ live: true, sessionId: 'live', status: 'running' });
    expect(project?.chats[1]).toMatchObject({
      live: false,
      sessionId: null,
      conversationId: 'conv-old',
      status: null,
    });
  });

  it('groups planner subagents into project.subagents with provenance, separate from human chats (PA-75)', async () => {
    const plannerChatId = 'pc-123';
    db.prepare('INSERT INTO planner_chats (id, workspace_name, title, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)').run(
      plannerChatId,
      'Default',
      'Planner Chat',
      1000,
      1000,
    );
    db.prepare(`
      INSERT INTO sessions (
        id, title, agent, command, args_json, cwd, env_keys_json,
        status, cols, rows, created_at, transport, planner_chat_id
      ) VALUES (?, 'Subagent Chat', 'claude', '', '[]', ?, '[]', 'running', 0, 0, 1000, 'structured', ?)
    `).run('subagent-sess', ws.project, plannerChatId);

    const [project] = await service.list([
      makeSession({ id: 'human-chat', cwd: ws.project }),
      makeSession({ id: 'subagent-sess', cwd: ws.project }),
    ]);

    expect(project.chats.map((c) => c.id)).toEqual(['human-chat']);
    expect(project.subagents.map((c) => c.id)).toEqual(['subagent-sess']);
    expect(project.subagents[0].plannerChatId).toBe(plannerChatId);
  });

  it('resolves plannerChatId for disk-only conversations if matched by conversation id (PA-75)', async () => {
    const plannerChatId = 'pc-456';
    db.prepare('INSERT INTO planner_chats (id, workspace_name, title, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)').run(
      plannerChatId,
      'Default',
      'Planner Chat 2',
      1000,
      1000,
    );
    db.prepare(`
      INSERT INTO sessions (
        id, title, agent, command, args_json, cwd, env_keys_json,
        status, cols, rows, created_at, transport, agent_session_id, planner_chat_id
      ) VALUES (?, 'Past Subagent', 'claude', '', '[]', ?, '[]', 'exited', 0, 0, 1000, 'structured', 'conv-subagent', ?)
    `).run('past-sess', ws.project, plannerChatId);

    writeTranscript(ws.project, 'conv-subagent', 'A subagent question');
    const [project] = await service.list([]);

    expect(project.chats.map((c) => c.id)).toEqual([]);
    expect(project.subagents.map((c) => c.id)).toEqual(['conv-subagent']);
    expect(project.subagents[0].plannerChatId).toBe(plannerChatId);
  });

  it('carries a live session limit refusal into its chat row', async () => {
    const limit = {
      kind: 'rate_limit' as const,
      provider: 'claude' as const,
      resetsAt: 1_788_673_800_000,
      limitType: 'five_hour',
      resetsAtLabel: null,
    };
    const [project] = await service.list([makeSession({ cwd: ws.project, rateLimit: limit })]);

    expect(project?.chats[0]?.rateLimit).toEqual(limit);
  });

  it('shows a resumed conversation once, as the live session', async () => {
    // The transcript and the session driving it are one chat. Listing both
    // would show a stale duplicate of the thing you are looking at.
    writeTranscript(ws.project, 'conv-1', 'Original');
    const [project] = await service.list([
      makeSession({ id: 'live', cwd: ws.project, agentSessionId: 'conv-1' }),
    ]);

    expect(project?.chats).toHaveLength(1);
    expect(project?.chats[0]).toMatchObject({
      sessionId: 'live',
      conversationId: 'conv-1',
      live: true,
    });
  });

  it('does not show a per-issue waiter as a second row for a conversation already listed (PA-27)', async () => {
    // The same "one chat, not two" rule as above, for a `per-issue` webhook
    // waiter instead of a resumed session: a waiter that names a conversation
    // already listed is that conversation's next turn, delayed by the working
    // tree, not a second run. Reported as "TWO TES-4" showing in the tree —
    // one placeholder row in "Queued", one for the chat it will resume.
    const queuedItem: QueuedRunSummary = {
      id: 'delivery-2',
      kind: 'webhook',
      title: 'TES-4',
      webhookId: 'hook-1',
      webhookName: 'Jira Intake',
      sessionId: null,
      agent: 'claude',
      agentDisplayName: 'Claude Code',
      position: 1,
      queuedAt: 1000,
      skipPermissionsEnabled: false,
      resumesConversationId: 'conv-tes-4',
    };
    const svc = new ProjectService({
      workspaces: new WorkspaceRegistry([ws.root]),
      conversations: new ConversationStore({
        projectsDir,
        workspaces: new WorkspaceRegistry([ws.root]),
        listRunningCwds: async () => [],
      }),
      db,
      version: '9.9.9',
      hostname: 'h',
      getQueuedWork: () => new Map([[ws.project, [queuedItem]]]),
    });

    const [project] = await svc.list([
      makeSession({ id: 'live', cwd: ws.project, agentSessionId: 'conv-tes-4' }),
    ]);

    expect(project?.chats.map((c) => c.conversationId)).toContain('conv-tes-4');
    expect(project?.queued).toHaveLength(0);
  });

  it('still shows a per-issue waiter with no existing conversation to resume (PA-27)', async () => {
    // The filter must be precise, not a blanket drop of every webhook waiter:
    // a brand-new issue has no chat to duplicate against, so it still shows.
    const queuedItem: QueuedRunSummary = {
      id: 'delivery-3',
      kind: 'webhook',
      title: 'TES-9',
      webhookId: 'hook-1',
      webhookName: 'Jira Intake',
      sessionId: null,
      agent: 'claude',
      agentDisplayName: 'Claude Code',
      position: 1,
      queuedAt: 1000,
      skipPermissionsEnabled: false,
      resumesConversationId: null,
    };
    const svc = new ProjectService({
      workspaces: new WorkspaceRegistry([ws.root]),
      conversations: new ConversationStore({
        projectsDir,
        workspaces: new WorkspaceRegistry([ws.root]),
        listRunningCwds: async () => [],
      }),
      db,
      version: '9.9.9',
      hostname: 'h',
      getQueuedWork: () => new Map([[ws.project, [queuedItem]]]),
    });

    const [project] = await svc.list([
      makeSession({ id: 'live', cwd: ws.project, agentSessionId: 'unrelated' }),
    ]);

    expect(project?.queued).toHaveLength(1);
    expect(project?.queued[0]?.title).toBe('TES-9');
  });

  it('collapses repeated resumes of the same chat into one row', async () => {
    // A non-forked resume keeps writing to the same transcript, but each
    // resume still mints a brand-new session row (finished ones are kept,
    // not reused) — so the same agentSessionId can be shared by several rows.
    // Only the live one should ever render as a chat.
    writeTranscript(ws.project, 'conv-1', 'Original');
    const [project] = await service.list([
      makeSession({
        id: 'first-resume',
        cwd: ws.project,
        agentSessionId: 'conv-1',
        status: 'exited',
        lastActivityAt: 1000,
      }),
      makeSession({
        id: 'second-resume',
        cwd: ws.project,
        agentSessionId: 'conv-1',
        status: 'running',
        lastActivityAt: 2000,
      }),
    ]);

    expect(project?.chats).toHaveLength(1);
    expect(project?.chats[0]).toMatchObject({ sessionId: 'second-resume', live: true });
  });

  it('picks the most recently touched row when none of the duplicates are live', async () => {
    writeTranscript(ws.project, 'conv-1', 'Original');
    const [project] = await service.list([
      makeSession({
        id: 'older-resume',
        cwd: ws.project,
        agentSessionId: 'conv-1',
        status: 'exited',
        lastActivityAt: 1000,
      }),
      makeSession({
        id: 'newer-resume',
        cwd: ws.project,
        agentSessionId: 'conv-1',
        status: 'exited',
        lastActivityAt: 2000,
      }),
    ]);

    expect(project?.chats).toHaveLength(1);
    expect(project?.chats[0]).toMatchObject({ sessionId: 'newer-resume', live: false });
  });

  it('collapses repeated attach/reattach of the same tmux pane into one Shell row', async () => {
    // Regression: detaching and reattaching to the same pane from the Shell
    // dialog mints a brand-new session row each time (same as a resumed
    // conversation does), but it is still the same pane. Grouped by
    // `adoptTargetId` the same way a resumed conversation is grouped by
    // `agentSessionId`, so the home screen doesn't grow one "Shell" entry
    // per attach — see `representativeSessions`/`groupKey`.
    const shells = service.shells([
      makeSession({
        id: 'first-attach',
        agent: 'shell',
        cwd: '/somewhere',
        adopted: true,
        adoptTargetId: 'pane-1',
        status: 'killed',
        lastActivityAt: 1000,
      }),
      makeSession({
        id: 'second-attach',
        agent: 'shell',
        cwd: '/somewhere',
        adopted: true,
        adoptTargetId: 'pane-1',
        status: 'running',
        lastActivityAt: 2000,
      }),
    ]);

    expect(shells).toHaveLength(1);
    expect(shells[0]).toMatchObject({ sessionId: 'second-attach', live: true, adopted: true });
  });

  it('does not group two different tmux panes into the same Shell row', async () => {
    const shells = service.shells([
      makeSession({ id: 'pane-a-sess', agent: 'shell', adopted: true, adoptTargetId: 'pane-a' }),
      makeSession({ id: 'pane-b-sess', agent: 'shell', adopted: true, adoptTargetId: 'pane-b' }),
    ]);
    expect(shells.map((c) => c.sessionId).sort()).toEqual(['pane-a-sess', 'pane-b-sess']);
  });

  // ---- The "Shell" category (PA-25) --------------------------------------

  it('files a non-adopted shell session under Shell, not under its directory', async () => {
    // The half of PA-25 that changed behaviour rather than just presentation:
    // a plain interactive shell started in a project folder used to sit in
    // that folder's chat list, beside the agent work it is not.
    const sessions = [
      makeSession({ id: 'plain-shell', agent: 'shell', agentDisplayName: 'Shell', cwd: ws.project }),
    ];

    expect(service.shells(sessions).map((s) => s.sessionId)).toEqual(['plain-shell']);
    const projects = await service.list(sessions);
    expect(projects.flatMap((p) => p.chats)).toHaveLength(0);
  });

  it('no longer emits a virtual:shell project for an adopted session', async () => {
    const sessions = [
      makeSession({ id: 'adopted', agent: 'shell', adopted: true, adoptTargetId: 'pane-1' }),
    ];
    const projects = await service.list(sessions);
    expect(projects.map((p) => p.cwd)).not.toContain('virtual:shell');
    expect(projects.flatMap((p) => p.chats)).toHaveLength(0);
    expect(service.shells(sessions)).toHaveLength(1);
  });

  it('carries each shell row\'s own directory, since nothing groups them by folder', async () => {
    const [shell] = service.shells([
      makeSession({ id: 'sh', agent: 'shell', cwd: ws.project }),
    ]);
    expect(shell?.cwd).toBe(ws.project);
    // `labelFor` abbreviates $HOME; a temp dir outside it comes back verbatim.
    expect(shell?.cwdLabel).toBeTruthy();
  });

  it('leaves a non-shell agent alone', async () => {
    // The category must not swallow ordinary chats: `isShellSession` is the
    // only thing standing between "Shell" and every terminal-transport agent.
    const sessions = [makeSession({ id: 'coding', agent: 'claude', cwd: ws.project })];
    expect(service.shells(sessions)).toHaveLength(0);
    expect((await service.list(sessions)).flatMap((p) => p.chats)).toHaveLength(1);
  });

  it('sorts shell rows by recency, busy first, like every other list', async () => {
    const shells = service.shells([
      makeSession({ id: 'old', agent: 'shell', lastActivityAt: 1000 }),
      makeSession({ id: 'busy', agent: 'shell', lastActivityAt: 1500, busySince: 1200 }),
      makeSession({ id: 'recent', agent: 'shell', lastActivityAt: 3000 }),
    ]);
    expect(shells.map((s) => s.sessionId)).toEqual(['busy', 'recent', 'old']);
  });

  it('shows the transcript-derived title for a live session, not its fixed creation-time name', async () => {
    // A session's own title is set once at creation and never updated
    // (`Claude Code · <folder>` for every fresh chat); Claude Code writes a
    // real, content-derived title into the transcript almost immediately.
    // Without picking that up, every live chat in one folder reads identically.
    writeTranscript(ws.project, 'conv-1', 'Fix the login bug');
    const [project] = await service.list([
      makeSession({
        id: 'live',
        cwd: ws.project,
        agentSessionId: 'conv-1',
        title: 'Claude Code · project',
      }),
    ]);

    expect(project?.chats).toHaveLength(1);
    expect(project?.chats[0]?.title).toBe('Fix the login bug');
  });

  it('falls back to the session\'s own title when no transcript matches yet', async () => {
    // A session with no agentSessionId (not yet started, or a non-Claude
    // agent), or one whose transcript has not appeared on disk yet, has
    // nothing to look up — it must keep its own title rather than showing
    // nothing or a lookup failure.
    const [project] = await service.list([
      makeSession({ id: 'live', cwd: ws.project, agentSessionId: null, title: 'Claude Code · project' }),
    ]);

    expect(project?.chats[0]?.title).toBe('Claude Code · project');
  });

  it('marks a finished session as not live but keeps it listed', async () => {
    const [project] = await service.list([
      makeSession({ id: 'done', cwd: ws.project, status: 'exited' }),
    ]);
    expect(project?.chats[0]).toMatchObject({ live: false, status: 'exited' });
  });

  it('falls back to creation time so a brand new chat is not sorted last', async () => {
    const [project] = await service.list([
      makeSession({ id: 'fresh', cwd: ws.project, createdAt: 5000, startedAt: null, lastActivityAt: null }),
    ]);
    expect(project?.chats[0]?.updatedAt).toBe(5000);
  });

  it('puts the most recently touched project first', async () => {
    const older = path.join(ws.root, 'older');
    fs.mkdirSync(older);
    const projects = await service.list([
      makeSession({ id: 'old', cwd: older, lastActivityAt: 1000 }),
      makeSession({ id: 'new', cwd: ws.project, lastActivityAt: 2000 }),
    ]);
    // Directories with work come first, newest first; empty ones follow.
    expect(projects.slice(0, 2).map((p) => p.name)).toEqual(['project', 'older']);
    expect(projects.slice(2).every((p) => p.chats.length === 0)).toBe(true);
  });

  it('keeps a busy project on top of an idle one even with an older busySince than the idle one\'s lastActivityAt', async () => {
    // Regression for the reorder-churn bug: a session mid-turn ticks
    // `lastActivityAt` on every streamed chunk, so sorting on that directly
    // made the list flip constantly whenever two agents were both producing
    // output. Sorting a busy chat by `busySince` (stamped once, at turn
    // start) instead means it stays on top for the whole turn regardless of
    // how recently the *idle* project below it finished.
    const older = path.join(ws.root, 'older');
    fs.mkdirSync(older);
    const projects = await service.list([
      makeSession({ id: 'busy', cwd: older, busy: true, busySince: 1000, lastActivityAt: 1500 }),
      makeSession({ id: 'idle', cwd: ws.project, busy: false, busySince: null, lastActivityAt: 9000 }),
    ]);
    expect(projects.slice(0, 2).map((p) => p.name)).toEqual(['older', 'project']);
  });

  it('keeps two concurrently-busy projects in a stable relative order regardless of their latest lastActivityAt', async () => {
    const a = path.join(ws.root, 'a-project');
    const b = path.join(ws.root, 'b-project');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    // 'a' became busy first, so it should stay on top even though 'b' has
    // since emitted a later chunk (a higher lastActivityAt).
    const projects = await service.list([
      makeSession({ id: 'a', cwd: a, busy: true, busySince: 1000, lastActivityAt: 5000 }),
      makeSession({ id: 'b', cwd: b, busy: true, busySince: 2000, lastActivityAt: 4000 }),
    ]);
    expect(projects.slice(0, 2).map((p) => p.name)).toEqual(['b-project', 'a-project']);
  });

  it('lists an added folder that has no chats yet', async () => {
    // A repo you have not started work in is still somewhere you can start it.
    // Hiding it made the home screen a history rather than a launcher.
    const projects = await service.list([]);
    const found = projects.find((p) => p.cwd === ws.root);
    expect(found).toBeDefined();
    expect(found?.chats).toEqual([]);
  });

  it('sorts empty folders stably, so the list does not shuffle', async () => {
    const registry = new WorkspaceRegistry([ws.root]);
    for (const name of ['zebra', 'alpha', 'mango']) {
      const dir = path.join(ws.root, name);
      fs.mkdirSync(dir);
      await registry.add(dir);
    }
    const svc = new ProjectService({
      workspaces: registry,
      conversations: new ConversationStore({
        projectsDir,
        workspaces: registry,
        listRunningCwds: async () => [],
      }),
      db,
      version: '1',
    });
    const first = (await svc.list([])).map((p) => p.name);
    const second = (await svc.list([])).map((p) => p.name);
    expect(first).toEqual(second);
    expect(first.indexOf('alpha')).toBeLessThan(first.indexOf('mango'));
  });

  it('hides build output by default without being told to', async () => {
    const junk = path.join(ws.root, '__pycache__');
    fs.mkdirSync(junk);
    const projects = await service.list([
      makeSession({ id: 'junk', cwd: junk }),
      makeSession({ id: 'real', cwd: ws.project }),
    ]);
    expect(projects.map((p) => p.name)).not.toContain('__pycache__');
    expect(projects.map((p) => p.name)).toContain('project');
  });

  it('shows a hidden project when explicitly asked, flagged as hidden', async () => {
    const junk = path.join(ws.root, 'node_modules');
    fs.mkdirSync(junk);
    const projects = await service.list([makeSession({ cwd: junk })], true);
    expect(projects[0]).toMatchObject({ name: 'node_modules', hidden: true });
  });

  it('lets an explicit unhide beat the default patterns', async () => {
    // Someone who unhides `dist` means it; the defaults must not re-hide it.
    const dist = path.join(ws.root, 'dist');
    fs.mkdirSync(dist);
    service.setHidden(dist, false);
    const projects = await service.list([makeSession({ cwd: dist })]);
    expect(projects.map((p) => p.name)).toContain('dist');
  });

  it('hides a project the user hid, and unhides it again', async () => {
    service.setHidden(ws.project, true);
    const names = async () => (await service.list([makeSession({ cwd: ws.project })])).map((p) => p.name);
    expect(await names()).not.toContain('project');

    service.setHidden(ws.project, false);
    expect(await names()).toContain('project');
  });

  it('drops a conversation the user removed, and keeps the transcript', async () => {
    writeTranscript(ws.project, 'gone', 'Old question');
    writeTranscript(ws.project, 'kept', 'Still wanted');

    hideChat(db, 'gone');
    const [project] = await service.list([]);
    expect(project?.chats.map((c) => c.id)).toEqual(['kept']);

    // Removal is a list decision, not a deletion.
    const dir = path.join(projectsDir, encodeProjectDir(ws.project));
    expect(fs.existsSync(path.join(dir, 'gone.jsonl'))).toBe(true);
  });

  it('reports the git branch for a project that has one', async () => {
    fs.mkdirSync(path.join(ws.project, '.git'));
    fs.writeFileSync(path.join(ws.project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const [project] = await service.list([makeSession({ cwd: ws.project })]);
    expect(project).toMatchObject({ isGitRepo: true, gitBranch: 'main' });
  });

  it('reports the git commit for a project that has one', async () => {
    fs.mkdirSync(path.join(ws.project, '.git'));
    fs.writeFileSync(path.join(ws.project, '.git', 'HEAD'), '9f3c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f\n');
    const [project] = await service.list([makeSession({ cwd: ws.project })]);
    expect(project).toMatchObject({ isGitRepo: true, gitCommit: '9f3c1a2' });
  });

  it('reports null gitStatus outside a repository, and never spawns git for it', async () => {
    const [project] = await service.list([makeSession({ cwd: ws.project })]);
    expect(project).toMatchObject({ isGitRepo: false, gitStatus: null });
  });

  describe('gitStatus', () => {
    // Real repos, matching this codebase's preference (see `worktree.test.ts`)
    // for spawning real git over faking `.git/HEAD` the way the branch tests
    // above do — unlike the branch, status has no cheap file-based equivalent.
    function initRepo(cwd: string): void {
      execFileSync('git', ['init', '-q'], { cwd });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd });
      fs.writeFileSync(path.join(cwd, 'file.txt'), 'one\n');
      execFileSync('git', ['add', 'file.txt'], { cwd });
      execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd });
    }

    // A fresh instance per test, with the cache TTL disabled so a second
    // `list()` call always re-spawns `git status` instead of serving a
    // stale answer — the point of the shared `service`'s default TTL is
    // exactly the opposite of what these tests need to assert.
    let liveService: ProjectService;
    beforeEach(() => {
      liveService = new ProjectService({
        workspaces: new WorkspaceRegistry([ws.root]),
        conversations: new ConversationStore({
          projectsDir,
          workspaces: new WorkspaceRegistry([ws.root]),
          listRunningCwds: async () => [],
        }),
        db,
        version: '9.9.9',
        gitStatusTtlMs: 0,
      });
    });

    it('reports unpushed for a repo with no remote configured', async () => {
      initRepo(ws.project);
      const [project] = await liveService.list([makeSession({ cwd: ws.project })]);
      expect(project).toMatchObject({ isGitRepo: true, gitStatus: 'unpushed' });
    });

    it('reports dirty for an uncommitted change', async () => {
      initRepo(ws.project);
      fs.writeFileSync(path.join(ws.project, 'file.txt'), 'two\n');
      const [project] = await liveService.list([makeSession({ cwd: ws.project })]);
      expect(project).toMatchObject({ gitStatus: 'dirty' });
    });

    it('reports clean once pushed and in sync, then unpushed again after a new local commit', async () => {
      const remote = fs.mkdtempSync('/tmp/pa-git-remote-');
      execFileSync('git', ['init', '-q', '--bare'], { cwd: remote });
      initRepo(ws.project);
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: ws.project });
      const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: ws.project })
        .toString()
        .trim();
      execFileSync('git', ['push', '-q', '-u', 'origin', branch], { cwd: ws.project });

      try {
        const [clean] = await liveService.list([makeSession({ cwd: ws.project })]);
        expect(clean).toMatchObject({ gitStatus: 'clean' });

        fs.writeFileSync(path.join(ws.project, 'file.txt'), 'two\n');
        execFileSync('git', ['commit', '-qam', 'second'], { cwd: ws.project });
        const [ahead] = await liveService.list([makeSession({ cwd: ws.project })]);
        expect(ahead).toMatchObject({ gitStatus: 'unpushed' });
      } finally {
        fs.rmSync(remote, { recursive: true, force: true });
      }
    });

    it('gives a folded worktree its own independent gitStatus', async () => {
      initRepo(ws.project);
      const worktreePath = path.join(ws.project, '.worktrees', 'feature-x');
      execFileSync('git', ['worktree', 'add', '-b', 'feature-x', worktreePath], { cwd: ws.project });
      // Real worktree creation (`WorktreeService.create`) excludes `.worktrees/`
      // from the main checkout's own `git status` — without it, the nested
      // worktree directory would read as an untracked change of the *main*
      // repo, which is exactly the cosmetic problem that exclude exists to avoid.
      fs.writeFileSync(path.join(ws.project, '.git', 'info', 'exclude'), '.worktrees/\n');
      fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'edited in the worktree\n');

      const [project] = await liveService.list([
        makeSession({ id: 'main', cwd: ws.project }),
        makeSession({ id: 'wt', cwd: worktreePath }),
      ]);
      expect(project).toMatchObject({ gitStatus: 'unpushed' });
      expect(project?.worktrees[0]).toMatchObject({ cwd: worktreePath, gitStatus: 'dirty' });
    });
  });

  describe('folding worktrees into their main checkout', () => {
    // Lays down `.git` (main) + `.git/worktrees/<name>` + a worktree
    // directory whose own `.git` file points at it — the shape a real
    // `git worktree add` produces, without spawning git.
    function addWorktree(worktreePath: string, branch: string): void {
      fs.mkdirSync(worktreePath, { recursive: true });
      const gitDir = path.join(ws.project, '.git', 'worktrees', branch);
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
      fs.writeFileSync(path.join(worktreePath, '.git'), `gitdir: ${gitDir}\n`);
    }

    beforeEach(() => {
      fs.mkdirSync(path.join(ws.project, '.git'));
      fs.writeFileSync(path.join(ws.project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    });

    it('folds a worktree nested under the project into its card instead of listing it separately', async () => {
      const worktreePath = path.join(ws.project, '.worktrees', 'feature-x');
      addWorktree(worktreePath, 'feature-x');

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project }),
        makeSession({ id: 'wt-sess', cwd: worktreePath, title: 'Worktree chat' }),
      ]);

      // `ws.root` itself is always present too — an added folder gets a place
      // even when empty — so this asserts the worktree isn't *also* its own
      // top-level row, not that the whole list has exactly one entry.
      expect(projects.some((p) => p.cwd === worktreePath)).toBe(false);
      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(1);
      expect(main?.worktrees[0]).toMatchObject({
        cwd: worktreePath,
        gitBranch: 'feature-x',
        isWorkspace: false,
        worktrees: [],
      });
      expect(main?.worktrees[0]?.chats.map((c) => c.title)).toEqual(['Worktree chat']);
    });

    it('folds a worktree even when it lives under a completely different workspace root', async () => {
      // The scenario a manually-created worktree hits: it was never nested
      // under the main checkout at all, just added (or already contained) as
      // its own directory elsewhere. Grouping is decided by the `.git`
      // indirection, not by directory containment.
      const otherRoot = fs.realpathSync(fs.mkdtempSync('/tmp/pa-other-root-'));
      const otherWorktree = path.join(otherRoot, 'test-1');
      addWorktree(otherWorktree, 'test-1');

      const registry = new WorkspaceRegistry([ws.root, otherRoot]);
      const svc = new ProjectService({
        workspaces: registry,
        conversations: new ConversationStore({
          projectsDir,
          workspaces: registry,
          listRunningCwds: async () => [],
        }),
        db,
        version: '1',
      });

      try {
        const projects = await svc.list([
          makeSession({ id: 'main-sess', cwd: ws.project }),
          makeSession({ id: 'other-sess', cwd: otherWorktree, title: 'Elsewhere chat' }),
        ]);
        // Neither the worktree itself, nor the bare root it happens to sit
        // under, shows up as an unrelated top-level project.
        expect(projects.some((p) => p.cwd === otherWorktree)).toBe(false);
        const main = projects.find((p) => p.cwd === ws.project);
        expect(main?.worktrees[0]).toMatchObject({ cwd: otherWorktree, gitBranch: 'test-1' });
      } finally {
        fs.rmSync(otherRoot, { recursive: true, force: true });
      }
    });

    it('leaves a worktree as its own top-level project when its main checkout is hidden', async () => {
      service.setHidden(ws.project, true);
      const worktreePath = path.join(ws.project, '.worktrees', 'orphan');
      addWorktree(worktreePath, 'orphan');

      // Default `includeHidden = false`, so the main checkout never becomes a
      // draft to fold into — the worktree has nowhere to nest and stays a
      // standalone row instead of silently disappearing.
      const projects = await service.list([makeSession({ cwd: worktreePath })]);
      expect(projects.some((p) => p.cwd === ws.project)).toBe(false);
      const orphan = projects.find((p) => p.cwd === worktreePath);
      expect(orphan).toMatchObject({ cwd: worktreePath, gitBranch: 'orphan', worktrees: [] });
    });

    it('rolls up chats in a worktree subdirectory to the worktree root instead of creating phantom worktrees', async () => {
      const worktreePath = path.join(ws.project, '.worktrees', 'feat-x');
      addWorktree(worktreePath, 'feat-x');
      const subDir = path.join(worktreePath, 'apps', 'server');
      fs.mkdirSync(subDir, { recursive: true });

      const projects = await service.list([
        makeSession({ id: 'sub-sess', cwd: subDir, title: 'Server chat in worktree' }),
      ]);
      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(1);
      expect(main?.worktrees[0]?.name).toBe('feat-x');
      expect(main?.worktrees[0]?.cwd).toBe(worktreePath);
      expect(main?.worktrees[0]?.chats).toHaveLength(1);
      expect(main?.worktrees[0]?.chats[0]?.title).toBe('Server chat in worktree');
      expect(projects.some((p) => p.name === 'server')).toBe(false);
    });

    it('sorts a project above idle ones while a folded worktree is mid-turn', async () => {
      const worktreePath = path.join(ws.project, '.worktrees', 'busy-branch');
      addWorktree(worktreePath, 'busy-branch');
      // Just needs to be its own visible project under the same root — not
      // itself a workspace root — for the sort comparison below.
      const other = path.join(ws.root, 'other-project');
      fs.mkdirSync(other);

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project, lastActivityAt: 5000 }),
        makeSession({
          id: 'wt-sess',
          cwd: worktreePath,
          busy: true,
          busySince: 9000,
          lastActivityAt: 9000,
        }),
        makeSession({ id: 'other-sess', cwd: other, lastActivityAt: 8000 }),
      ]);

      // `other` was touched more recently than the main checkout's own chat,
      // but the worktree folded into the main checkout is busy right now —
      // that has to outrank a merely-idle-but-recent chat elsewhere. Compared
      // by relative position rather than the exact array, since the always-
      // present (empty) `ws.root` entry sorts in too.
      const indexOf = (cwd: string) => projects.findIndex((p) => p.cwd === cwd);
      expect(indexOf(ws.project)).toBeLessThan(indexOf(other));
    });

    it('folds a deleted worktree into its main checkout and marks it isDeleted', async () => {
      const deletedWorktreePath = path.join(ws.project, '.worktrees', 'deleted-feat');
      // The worktree directory does NOT exist on disk (was removed by git worktree remove)
      expect(fs.existsSync(deletedWorktreePath)).toBe(false);

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project }),
        makeSession({ id: 'deleted-wt-sess', cwd: deletedWorktreePath, title: 'Old chat in deleted wt' }),
      ]);

      expect(projects.some((p) => p.cwd === deletedWorktreePath)).toBe(false);
      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(1);
      expect(main?.worktrees[0]).toMatchObject({
        cwd: deletedWorktreePath,
        name: 'deleted-feat',
        isDeleted: true,
        isGitRepo: false,
      });
      expect(main?.worktrees[0]?.chats.map((c) => c.title)).toEqual(['Old chat in deleted wt']);
    });

    it('sorts active worktrees before deleted worktrees', async () => {
      const activeWorktreePath = path.join(ws.project, '.worktrees', 'z-active');
      const deletedWorktreePath = path.join(ws.project, '.worktrees', 'a-deleted');
      addWorktree(activeWorktreePath, 'z-active');

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project }),
        makeSession({ id: 'act-sess', cwd: activeWorktreePath }),
        makeSession({ id: 'del-sess', cwd: deletedWorktreePath }),
      ]);

      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(2);
      expect(main?.worktrees[0]?.name).toBe('z-active');
      expect(main?.worktrees[0]?.isDeleted).toBeUndefined();
      expect(main?.worktrees[1]?.name).toBe('a-deleted');
      expect(main?.worktrees[1]?.isDeleted).toBe(true);
    });

    it('excludes finished sessions whose agentSessionId or sessionId was hidden', async () => {
      const deletedWorktreePath = path.join(ws.project, '.worktrees', 'deleted-hidden');
      hideChat(db, 'hidden-conv-id');
      hideChat(db, 'hidden-sess-id');

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project }),
        makeSession({
          id: 'del-sess-1',
          cwd: deletedWorktreePath,
          agentSessionId: 'hidden-conv-id',
          title: 'Hidden conversation',
          status: 'exited',
        }),
        makeSession({
          id: 'hidden-sess-id',
          cwd: deletedWorktreePath,
          title: 'Hidden session id',
          status: 'exited',
        }),
        makeSession({
          id: 'visible-sess',
          cwd: deletedWorktreePath,
          title: 'Visible chat',
          status: 'exited',
        }),
      ]);

      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(1);
      expect(main?.worktrees[0]?.chats.map((c) => c.title)).toEqual(['Visible chat']);
    });

    it('does not exclude a live session even if its agentSessionId or sessionId was previously hidden, and unhides it', async () => {
      const deletedWorktreePath = path.join(ws.project, '.worktrees', 'deleted-hidden');
      hideChat(db, 'hidden-conv-id');
      hideChat(db, 'hidden-sess-id');

      const projects = await service.list([
        makeSession({ id: 'main-sess', cwd: ws.project }),
        makeSession({
          id: 'live-resumed',
          cwd: deletedWorktreePath,
          agentSessionId: 'hidden-conv-id',
          title: 'Resumed conversation',
          status: 'running',
        }),
      ]);

      const main = projects.find((p) => p.cwd === ws.project);
      expect(main?.worktrees).toHaveLength(1);
      expect(main?.worktrees[0]?.chats.map((c) => c.title)).toEqual(['Resumed conversation']);
      // Should have been unhidden in the database as well
      const hidden = readHiddenChats(db);
      expect(hidden.has('hidden-conv-id')).toBe(false);
    });
  });

  it('drops a directory once its folder is no longer a project', async () => {
    // "Remove this folder" has to actually remove it. A folder with history is
    // exactly where doing nothing would look broken. Nothing is deleted: the
    // chats come back if the folder is added again.
    const registry = new WorkspaceRegistry([ws.root]);
    const svc = new ProjectService({
      workspaces: registry,
      conversations: new ConversationStore({
        projectsDir,
        workspaces: registry,
        listRunningCwds: async () => [],
      }),
      db,
      version: '1',
    });
    const session = makeSession({ cwd: ws.project });
    expect((await svc.list([session])).map((p) => p.cwd)).toContain(ws.project);

    registry.remove(ws.root);
    expect(await svc.list([session])).toEqual([]);

    await registry.add(ws.root);
    expect((await svc.list([session])).map((p) => p.cwd)).toContain(ws.project);
  });

  it('marks which projects are folders the user added', async () => {
    const sub = path.join(ws.project, 'subdir');
    fs.mkdirSync(sub);
    const projects = await service.list([makeSession({ cwd: sub })]);
    // The root was added; a directory a session merely ran in was not.
    expect(projects.find((p) => p.cwd === ws.root)?.isWorkspace).toBe(true);
    expect(projects.find((p) => p.cwd === sub)?.isWorkspace).toBe(false);
  });
});

describe('GET /api/projects', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(() => t.cleanup());

  it('requires authentication', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/projects' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the host alongside the projects', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.host.name).toBeTruthy();
    expect(Array.isArray(body.projects)).toBe(true);
  });

  it('lists a session it just started, under its own directory', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: TEST_AGENT_ID, cwd: t.projectDir, cols: 80, rows: 24 },
    });
    expect(created.statusCode).toBe(201);

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: t.cookie },
    });
    const project = res.json().projects.find((p: { cwd: string }) => p.cwd === t.projectDir);
    expect(project).toBeDefined();
    expect(project.chats.map((c: { sessionId: string }) => c.sessionId)).toContain(
      created.json().id,
    );
  });

  it('exposes one host today', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/hosts',
      headers: { cookie: t.cookie },
    });
    expect(res.json().hosts).toHaveLength(1);
  });
});

describe('GET /api/sessions/:id/history', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(() => t.cleanup());

  it('requires authentication', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/sessions/whatever/history' });
    expect(res.statusCode).toBe(401);
  });

  it('is empty for a session that is not resuming anything', async () => {
    // A fresh session streams its own events; replaying them from disk as
    // "history" would render every message twice.
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: TEST_AGENT_ID, cwd: t.projectDir, cols: 80, rows: 24 },
    });
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${created.json().id}/history`,
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().events).toEqual([]);
  });

  it('is empty rather than an error for an unknown session', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/does-not-exist/history',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().events).toEqual([]);
  });

  /**
   * A session no longer tracked in memory (evicted, or the process ended
   * before a server restart) used to report no conversation at all, however
   * long its own DB row had been sitting there with `agent_session_id`
   * filled in — `resumedConversationId` only ever checked the live map.
   * Regression: reopening an old, already-finished chat from the home
   * screen looked permanently empty, confirmed live against a real deployed
   * instance for an agy chat several server restarts old.
   */
  function insertFinishedStructuredSession(
    t: TestApp,
    id: string,
    agent: string,
    agentSessionId: string,
  ): void {
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, args_json, cwd, env_keys_json,
                               status, cols, rows, created_at, transport, agent_session_id)
         VALUES (?, ?, ?, '', '[]', ?, '[]', 'killed', 0, 0, ?, 'structured', ?)`,
      )
      .run(id, `${agent} chat`, agent, t.projectDir, Date.now(), agentSessionId);
  }

  it("falls back to the database's own agent_session_id once a session is no longer live", async () => {
    insertFinishedStructuredSession(t, 'long-gone', 'claude', 'claude-convo-id');

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/long-gone/history',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    // No real transcript on disk for a made-up id, so events stay empty —
    // what matters here is that the conversation was even identified at all.
    expect(res.json().conversationId).toBe('claude-convo-id');
  });

  it("reads an agy session's own local transcript instead of the Claude-only ConversationStore", async () => {
    const brainDir = fs.mkdtempSync('/tmp/pa-agy-brain-route-');
    try {
      const logsDir = path.join(brainDir, 'agy-convo-id', '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nwhat happened here?\n</USER_REQUEST>',
          }),
          JSON.stringify({
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: 'Here is what happened.',
          }),
        ].join('\n'),
      );

      const withAgy = await createTestApp({}, undefined, new AgyTranscriptStore({ brainDir }));
      try {
        insertFinishedStructuredSession(withAgy, 'agy-chat', 'agy', 'agy-convo-id');
        const res = await withAgy.app.inject({
          method: 'GET',
          url: '/api/sessions/agy-chat/history',
          headers: { cookie: withAgy.cookie },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.conversationId).toBe('agy-convo-id');
        expect(body.events).toEqual([
          { kind: 'user_prompt', id: 'hist_agy_agy-convo-id_0', text: 'what happened here?' },
          { kind: 'text', id: 'hist_agy_agy-convo-id_1', text: 'Here is what happened.' },
        ]);
      } finally {
        await withAgy.cleanup();
      }
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("reads a pi session's own local transcript instead of the Claude-only ConversationStore", async () => {
    const sessionsDir = fs.mkdtempSync('/tmp/pa-pi-sessions-route-');
    try {
      // `insertFinishedStructuredSession` records `t.projectDir` as the
      // session's own cwd — `PiTranscriptStore` needs that exact cwd to find
      // the right project directory, the same way a real resume would.
      const withPi = await createTestApp({}, undefined, undefined, new PiTranscriptStore({ sessionsDir }));
      try {
        const dir = path.join(
          sessionsDir,
          `--${withPi.projectDir.replace(/^\//, '').replace(/\//g, '-')}--`,
        );
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, '2026-08-14T18-05-57-898Z_pi-convo-id.jsonl'),
          [
            JSON.stringify({ type: 'session', version: 3, id: 'pi-convo-id', timestamp: '2026-08-14T18:05:57.898Z', cwd: withPi.projectDir }),
            JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-08-14T18:05:57.971Z', message: { role: 'user', content: 'what happened here?' } }),
            JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-08-14T18:05:58.971Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is what happened.' }] } }),
          ].join('\n'),
        );

        insertFinishedStructuredSession(withPi, 'pi-chat', 'pi', 'pi-convo-id');
        const res = await withPi.app.inject({
          method: 'GET',
          url: '/api/sessions/pi-chat/history',
          headers: { cookie: withPi.cookie },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.conversationId).toBe('pi-convo-id');
        expect(body.events).toEqual([
          { kind: 'user_prompt', id: 'pi_hist_0', text: 'what happened here?' },
          { kind: 'text', id: 'pi_hist_1_0', text: 'Here is what happened.' },
          {
            kind: 'turn_complete',
            stopReason: null,
            isError: false,
            numTurns: null,
            durationMs: null,
            costUsd: null,
            inputTokens: null,
            outputTokens: null,
          },
        ]);
      } finally {
        await withPi.cleanup();
      }
    } finally {
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("reads a codex session's history over the shared app-server instead of the Claude-only ConversationStore", async () => {
    // See tests/fixtures/fake-codex-app-server.mjs: `thread/resume` always
    // returns one canned turn with real content, regardless of threadId.
    const withCodex = await createTestApp({ POCKETAGENT_CODEX_BIN: CODEX_FIXTURE });
    insertFinishedStructuredSession(withCodex, 'codex-chat', 'codex', 'thread_existing');
    const res = await withCodex.app.inject({
      method: 'GET',
      url: '/api/sessions/codex-chat/history',
      headers: { cookie: withCodex.cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversationId).toBe('thread_existing');
    expect(body.events).toEqual(
      expect.arrayContaining([
        { kind: 'user_prompt', id: 'item_hist_1', text: 'what does this repo do?' },
        { kind: 'text', id: 'item_hist_2', text: 'It is a remote-control server for coding agents.' },
      ]),
    );
    await withCodex.cleanup();
  });

  it("reads an opencode session's history over the shared server instead of the Claude-only ConversationStore", async () => {
    // See tests/fixtures/fake-opencode-server.mjs: `GET /session/:id/message`
    // always returns the same canned history, regardless of session id.
    const withOpencode = await createTestApp({ POCKETAGENT_OPENCODE_BIN: OPENCODE_FIXTURE });
    insertFinishedStructuredSession(withOpencode, 'opencode-chat', 'opencode', 'ses_existing');
    const res = await withOpencode.app.inject({
      method: 'GET',
      url: '/api/sessions/opencode-chat/history',
      headers: { cookie: withOpencode.cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversationId).toBe('ses_existing');
    expect(body.events).toEqual(
      expect.arrayContaining([
        { kind: 'user_prompt', id: 'msg_hist_u', text: 'what is in this dir?' },
        { kind: 'text', id: 'prt_hist_text', text: 'Just file.txt.' },
      ]),
    );
    await withOpencode.cleanup();
  });
});

describe('removing and hiding over HTTP', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(() => t.cleanup());

  const headers = () => ({ cookie: t.cookie });

  const startSession = async (cwd: string = t.projectDir): Promise<string> => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: headers(),
      payload: { agent: TEST_AGENT_ID, cwd, cols: 80, rows: 24 },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };

  const chatsIn = async (cwd: string) => {
    const res = await t.app.inject({ method: 'GET', url: '/api/projects', headers: headers() });
    const project = res.json().projects.find((p: { cwd: string }) => p.cwd === cwd);
    return (project?.chats ?? []) as { id: string; live: boolean }[];
  };

  it('refuses to remove a running session rather than orphaning it', async () => {
    const id = await startSession();
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { sessionId: id },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('session_running');
    expect((await chatsIn(t.projectDir)).map((c) => c.id)).toContain(id);
  });

  it('removes a finished session from the list', async () => {
    const id = await startSession();
    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: headers() });
    await waitFor(async () => !(await chatsIn(t.projectDir)).some((c) => c.live));

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { sessionId: id },
    });
    expect(res.statusCode).toBe(200);
    expect((await chatsIn(t.projectDir)).map((c) => c.id)).not.toContain(id);
  });

  it('treats removing something already gone as success', async () => {
    // The desired end state is "not in the list", which is already true.
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { sessionId: 'never-existed' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a remove that names nothing', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('clears finished chats but leaves running ones', async () => {
    const finished = await startSession();
    const running = await startSession();
    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${finished}`, headers: headers() });
    await waitFor(async () => (await chatsIn(t.projectDir)).some((c) => !c.live));

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects/clear-finished',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(res.statusCode).toBe(200);

    const ids = (await chatsIn(t.projectDir)).map((c) => c.id);
    expect(ids).toContain(running);
    expect(ids).not.toContain(finished);
  });

  it('refuses to hide a project with a live session, same as removing one', async () => {
    const id = await startSession();
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects/hide',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('session_running');
    // Refused, not silently ignored — the chat is still listed and unhidden.
    expect((await chatsIn(t.projectDir)).map((c) => c.id)).toContain(id);
  });

  it('hides and unhides a project', async () => {
    const id = await startSession();
    expect(await chatsIn(t.projectDir)).not.toHaveLength(0);
    // Hiding a project out from under a running session would drop it from
    // every future `/api/projects` poll with no way back short of un-hiding
    // blind — stop it first, same as removing a single chat.
    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: headers() });
    await waitFor(async () => !(await chatsIn(t.projectDir)).some((c) => c.live));

    await t.app.inject({
      method: 'POST',
      url: '/api/projects/hide',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(await chatsIn(t.projectDir)).toHaveLength(0);

    // Still there, just not listed.
    const withHidden = await t.app.inject({
      method: 'GET',
      url: '/api/projects?includeHidden=1',
      headers: headers(),
    });
    expect(
      withHidden.json().projects.find((p: { cwd: string }) => p.cwd === t.projectDir).hidden,
    ).toBe(true);

    await t.app.inject({
      method: 'POST',
      url: '/api/projects/unhide',
      headers: headers(),
      payload: { cwd: t.projectDir },
    });
    expect(await chatsIn(t.projectDir)).not.toHaveLength(0);
  });

  it('hides a project whose directory was deleted (e.g. a removed worktree)', async () => {
    // Reproduces: create a worktree, run a session in it, delete the
    // worktree. The chat's history keeps its row on the home screen (see
    // ProjectService.list), but `fs.realpath` on the now-missing directory
    // used to make hide/unhide 404 before setHidden ever ran.
    const worktreeDir = path.join(t.projectDir, 'worktree');
    fs.mkdirSync(worktreeDir);
    const id = await startSession(worktreeDir);
    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: headers() });
    await waitFor(async () => !(await chatsIn(worktreeDir)).some((c) => c.live));
    fs.rmSync(worktreeDir, { recursive: true, force: true });

    const hide = await t.app.inject({
      method: 'POST',
      url: '/api/projects/hide',
      headers: headers(),
      payload: { cwd: worktreeDir },
    });
    expect(hide.statusCode).toBe(200);
    expect(await chatsIn(worktreeDir)).toHaveLength(0);

    const withHidden = await t.app.inject({
      method: 'GET',
      url: '/api/projects?includeHidden=1',
      headers: headers(),
    });
    expect(
      withHidden.json().projects.find((p: { cwd: string }) => p.cwd === worktreeDir)?.hidden,
    ).toBe(true);

    const unhide = await t.app.inject({
      method: 'POST',
      url: '/api/projects/unhide',
      headers: headers(),
      payload: { cwd: worktreeDir },
    });
    expect(unhide.statusCode).toBe(200);
    expect(await chatsIn(worktreeDir)).not.toHaveLength(0);
  });

  it('clears finished chats in a deleted worktree directory', async () => {
    const worktreeDir = path.join(t.projectDir, 'worktree-clear');
    fs.mkdirSync(worktreeDir);
    const id = await startSession(worktreeDir);
    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: headers() });
    await waitFor(async () => !(await chatsIn(worktreeDir)).some((c) => c.live));
    fs.rmSync(worktreeDir, { recursive: true, force: true });

    const clear = await t.app.inject({
      method: 'POST',
      url: '/api/projects/clear-finished',
      headers: headers(),
      payload: { cwd: worktreeDir },
    });
    expect(clear.statusCode).toBe(200);
    expect(await chatsIn(worktreeDir)).toHaveLength(0);
  });

  it('removes all sessions matching a conversationId when removed', async () => {
    const worktreeDir = path.join(t.projectDir, 'worktree-multi-sess');
    const convId = 'multi-sess-conv-1';
    t.db
      .prepare(
        `INSERT INTO sessions
           (id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
            cols, rows, created_at, started_at, transport, agent_session_id)
         VALUES
           ('sess-a', 'Session A', 'claude', '', '[]', ?, '[]', 'finished', NULL, 0, 0, 1000, 1000, 'structured', ?),
           ('sess-b', 'Session B', 'claude', '', '[]', ?, '[]', 'finished', NULL, 0, 0, 2000, 2000, 'structured', ?)`,
      )
      .run(worktreeDir, convId, worktreeDir, convId);

    const remove = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: headers(),
      payload: { conversationId: convId, sessionId: 'sess-b' },
    });
    expect(remove.statusCode).toBe(200);

    const rows = t.db
      .prepare('SELECT id FROM sessions WHERE agent_session_id = ?')
      .all(convId);
    expect(rows).toHaveLength(0);
    expect(await chatsIn(worktreeDir)).toHaveLength(0);
  });

  it('will not hide a directory outside the workspace roots', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects/hide',
      headers: headers(),
      payload: { cwd: '/etc' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('requires authentication for every one of them', async () => {
    for (const url of [
      '/api/chats/remove',
      '/api/projects/clear-finished',
      '/api/projects/hide',
      '/api/projects/unhide',
    ]) {
      const res = await t.app.inject({ method: 'POST', url, payload: { cwd: '/tmp' } });
      expect(res.statusCode, url).toBe(401);
    }
  });
});

describe('PA-314 GET /api/sessions/:id optional git metadata', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp();
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const authHeaders = () => ({ cookie: t.cookie, origin: 'http://localhost' });

  function runGit(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  }

  function insertSessionRow(id: string, cwd: string): void {
    t.db
      .prepare(
        `INSERT INTO sessions
           (id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
            cols, rows, created_at, started_at, transport)
         VALUES (?, ?, 'claude', '', '[]', ?, '[]', 'exited', NULL, 80, 24, 1000, 1000, 'structured')`,
      )
      .run(id, `Session ${id}`, cwd);
  }

  it('returns cached gitBranch, gitStatus, gitCommit, and worktreeName for git and worktree sessions without scanning unrelated projects', async () => {
    // Set up a bare origin + main git repo + linked worktree + unrelated sibling folder.
    const bareOrigin = path.join(t.projectDir, 'origin.git');
    const repoDir = path.join(t.projectDir, 'my-repo');
    const unrelatedDir = path.join(t.projectDir, 'unrelated-non-git');
    fs.mkdirSync(bareOrigin, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });

    runGit(bareOrigin, ['init', '--bare']);
    runGit(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.worktrees/\n');
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
    runGit(repoDir, ['add', '.gitignore', 'README.md']);
    runGit(repoDir, ['commit', '-m', 'init']);
    runGit(repoDir, ['remote', 'add', 'origin', bareOrigin]);
    runGit(repoDir, ['push', '-u', 'origin', 'main']);

    const expectedCommit = runGit(repoDir, ['rev-parse', '--short=7', 'HEAD']);

    // Create a linked git worktree with an uncommitted modification (dirty).
    const wtDir = path.join(repoDir, '.worktrees', 'epic-pa-314');
    runGit(repoDir, ['worktree', 'add', '-b', 'feat/header-pill', wtDir]);
    fs.writeFileSync(path.join(wtDir, 'dirty.txt'), 'wip\n');

    // Also test a subdirectory inside the main repo.
    const subDir = path.join(repoDir, 'apps', 'web');
    fs.mkdirSync(subDir, { recursive: true });

    insertSessionRow('sess-main', repoDir);
    insertSessionRow('sess-wt', wtDir);
    insertSessionRow('sess-sub', subDir);
    insertSessionRow('sess-plain', unrelatedDir);

    const listProjectsSpy = vi.spyOn(t.app.pocket.projects, 'list');
    const listWorkspacesSpy = vi.spyOn(t.app.pocket.workspaces, 'list');
    const listConversationsSpy = vi.spyOn(t.app.pocket.conversations, 'list');

    // 1. Main checkout: clean, worktreeName null.
    const mainRes = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-main',
      headers: authHeaders(),
    });
    expect(mainRes.statusCode).toBe(200);
    const mainBody = mainRes.json() as SessionInfo;
    expect(mainBody.gitBranch).toBe('main');
    expect(mainBody.gitStatus).toBe('clean');
    expect(mainBody.gitCommit).toBe(expectedCommit);
    expect(mainBody.worktreeName).toBeNull();

    // 2. Linked worktree: dirty, worktreeName matches worktree folder basename.
    const wtRes = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-wt',
      headers: authHeaders(),
    });
    expect(wtRes.statusCode).toBe(200);
    const wtBody = wtRes.json() as SessionInfo;
    expect(wtBody.gitBranch).toBe('feat/header-pill');
    expect(wtBody.gitStatus).toBe('dirty');
    expect(wtBody.gitCommit).toBe(expectedCommit);
    expect(wtBody.worktreeName).toBe('epic-pa-314');

    // 3. Subdirectory inside main checkout: rolls up to main repo root and reuses cached status.
    const subRes = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-sub',
      headers: authHeaders(),
    });
    expect(subRes.statusCode).toBe(200);
    const subBody = subRes.json() as SessionInfo;
    expect(subBody.gitBranch).toBe('main');
    expect(subBody.gitStatus).toBe('clean');
    expect(subBody.gitCommit).toBe(expectedCommit);
    expect(subBody.worktreeName).toBeNull();

    // 4. Non-git directory: omits git metadata.
    const plainRes = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-plain',
      headers: authHeaders(),
    });
    expect(plainRes.statusCode).toBe(200);
    const plainBody = plainRes.json() as SessionInfo;
    expect(plainBody.gitBranch).toBeUndefined();
    expect(plainBody.gitStatus).toBeUndefined();
    expect(plainBody.gitCommit).toBeUndefined();
    expect(plainBody.worktreeName).toBeUndefined();

    // 5. Never scans all projects, workspaces, or conversations.
    expect(listProjectsSpy).not.toHaveBeenCalled();
    expect(listWorkspacesSpy).not.toHaveBeenCalled();
    expect(listConversationsSpy).not.toHaveBeenCalled();
  });
});
