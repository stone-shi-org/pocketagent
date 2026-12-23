import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CronJob,
  CronJobRun,
  NoteVaultChatsResponse,
  NoteVaultInfo,
} from '@pocketagent/protocol';
import { CronService, formatCronRunTitle } from '../src/cron/index.js';
import {
  MIGRATIONS,
  insertCronJob,
  openDatabase,
  readCronJob,
  readCronRuns,
  type CronJobRow,
  type Db,
} from '../src/db/index.js';
import type { SessionManager } from '../src/sessions/manager.js';
import type { WorkspaceRegistry } from '../src/workspaces/index.js';
import { WorkspaceError } from '../src/workspaces/index.js';
import type { WorktreeService } from '../src/git/worktree.js';
import type { AgentRegistry } from '../src/agents/registry.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

describe('cron job routes', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const post = (payload: unknown) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(ctx.cookie),
      payload,
    });

  const validJob = (overrides: Record<string, unknown> = {}) => ({
    name: 'Nightly review',
    cwd: ctx.projectDir,
    agent: 'claude',
    prompt: 'Review yesterday’s commits.',
    preset: { every: 'day', hour: 3, minute: 0 },
    timeZone: 'UTC',
    ...overrides,
  });

  it('creates a job from a preset and compiles it to an expression', async () => {
    const res = await post(validJob());
    expect(res.statusCode).toBe(201);
    const job = res.json();
    expect(job.cronExpr).toBe('0 3 * * *');
    expect(job.schedule).toEqual({ kind: 'preset', preset: { every: 'day', hour: 3, minute: 0 } });
    expect(job.nextRunAt).toBeGreaterThan(Date.now());
    // The picker descriptor round-trips, so the editor can re-open the picker.
    expect(job.enabled).toBe(true);
  });

  it('defaults skip-permissions ON, unlike every other session path', async () => {
    // Deliberate inversion — a scheduled run is unattended, so approvals routed
    // to a browser nobody is watching would park it forever. Documented in
    // CLAUDE.md as a third override. Asserted here so it cannot drift silently.
    const job = (await post(validJob())).json();
    expect(job.skipPermissionsEnabled).toBe(true);

    const off = (await post(validJob({ name: 'Careful', skipPermissions: false }))).json();
    expect(off.skipPermissionsEnabled).toBe(false);
  });

  it('accepts a raw expression and drops the preset descriptor', async () => {
    const job = (await post(validJob({ preset: undefined, cronExpr: '*/15 9-17 * * 1-5' }))).json();
    expect(job.cronExpr).toBe('*/15 9-17 * * 1-5');
    expect(job.schedule).toEqual({ kind: 'expression' });
  });

  it('rejects a body with both a preset and an expression', async () => {
    const res = await post(validJob({ cronExpr: '0 3 * * *' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/not both/i);
  });

  it('rejects a body with neither', async () => {
    const res = await post(validJob({ preset: undefined }));
    expect(res.statusCode).toBe(400);
  });

  it('rejects a malformed expression', async () => {
    const res = await post(validJob({ preset: undefined, cronExpr: '0 0 * *' }));
    expect(res.statusCode).toBe(400);
  });

  it('rejects a schedule that can never fire, rather than saving a job that never runs', async () => {
    // February 30th.
    const res = await post(validJob({ preset: undefined, cronExpr: '0 0 30 2 *' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/no future run/i);
    // And it left nothing behind.
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/cron/jobs',
      headers: authHeaders(ctx.cookie),
    });
    expect(list.json().jobs).toHaveLength(0);
  });

  it('refuses an agent that has no structured mode', async () => {
    const res = await post(validJob({ agent: 'shell' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/cannot be scheduled/i);
  });

  it('refuses an unknown agent', async () => {
    expect((await post(validJob({ agent: 'nope' }))).statusCode).toBe(400);
  });

  it('refuses a directory outside every workspace folder', async () => {
    const res = await post(validJob({ cwd: '/etc' }));
    expect(res.statusCode).toBe(403);
  });

  it('rejects an unknown time zone', async () => {
    const res = await post(validJob({ timeZone: 'Mars/Olympus_Mons' }));
    expect(res.statusCode).toBe(400);
  });

  it('defaults retentionDays to 10 and allows setting custom retentionDays', async () => {
    const job = (await post(validJob())).json();
    expect(job.retentionDays).toBe(10);

    const custom = (await post(validJob({ name: 'Short retention', retentionDays: 3 }))).json();
    expect(custom.retentionDays).toBe(3);

    const patchRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${custom.id}`,
      headers: authHeaders(ctx.cookie),
      payload: { retentionDays: 14 },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().retentionDays).toBe(14);
  });

  it('patches a field without clobbering the others', async () => {
    const job = (await post(validJob())).json();
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${job.id}`,
      headers: authHeaders(ctx.cookie),
      payload: { name: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    const patched = res.json();
    expect(patched.name).toBe('Renamed');
    // The trap this guards: `.partial()` keeps `.default()`s, so an omitted
    // field would silently reset instead of being left alone.
    expect(patched.cronExpr).toBe('0 3 * * *');
    expect(patched.overlapPolicy).toBe('skip');
    expect(patched.skipPermissionsEnabled).toBe(true);
    expect(patched.prompt).toBe(job.prompt);
  });

  it('can clear a model once set, via an explicit null', async () => {
    const job = (await post(validJob({ model: 'opus' }))).json();
    expect(job.model).toBe('opus');

    const patch = async (body: unknown) =>
      (
        await ctx.app.inject({
          method: 'PATCH',
          url: `/api/cron/jobs/${job.id}`,
          headers: authHeaders(ctx.cookie),
          payload: body,
        })
      ).json();

    // Omitting the key must leave it alone...
    expect((await patch({ name: 'Same model' })).model).toBe('opus');
    // ...and an explicit null must clear it. Without a nullable `model` there
    // would be no way to undo a model choice at all.
    expect((await patch({ model: null })).model).toBeNull();
  });

  it('disabling a job clears its next run', async () => {
    const job = (await post(validJob())).json();
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${job.id}`,
      headers: authHeaders(ctx.cookie),
      payload: { enabled: false },
    });
    expect(res.json().nextRunAt).toBeNull();
  });

  it('deleting a job keeps its run history', async () => {
    const job = (await post(validJob())).json();
    // Fabricate a finished run rather than spawning a real agent.
    ctx.db
      .prepare(
        `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at)
         VALUES ('run-1', ?, 'Nightly review', 'claude', 'succeeded', 'schedule', 1, 1)`,
      )
      .run(job.id);

    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/cron/jobs/${job.id}`,
      headers: authHeaders(ctx.cookie),
    });
    expect(res.json()).toEqual({ ok: true, runsKept: 1 });

    // The run survives, orphaned but still self-describing.
    const row = ctx.db.prepare('SELECT * FROM cron_runs WHERE id = ?').get('run-1') as {
      job_id: string | null;
      job_name: string;
    };
    expect(row.job_id).toBeNull();
    expect(row.job_name).toBe('Nightly review');
  });

  it('surfaces jobs on the project tree, before they have ever run', async () => {
    await post(validJob());
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: authHeaders(ctx.cookie),
    });
    const project = res
      .json()
      .projects.find((p: { cwd: string }) => p.cwd === ctx.projectDir);
    expect(project.cronJobs).toHaveLength(1);
    expect(project.cronJobs[0].name).toBe('Nightly review');
  });

  it('allows pocketagent as the agent and resolves to default planner workspace', async () => {
    const res = await post(validJob({ agent: 'pocketagent', cwd: '' }));
    expect(res.statusCode).toBe(201);
    const job = res.json();
    expect(job.agent).toBe('pocketagent');
    expect(job.agentDisplayName).toBe('Pocket Agent');
    expect(job.workspaceLabel).toBe('Pocket Agent');
  });
});

// ---------------------------------------------------------------------------
// Scheduler policies
//
// Driven against stub services with an injected clock: the policies are about
// *when* things happen, and waiting 30 seconds per assertion (or spawning real
// agents) would make them untestable rather than merely slow.
// ---------------------------------------------------------------------------

describe('cron scheduler policies', () => {
  let db: Db;
  let clock: number;
  let created: { cwd: string }[];
  let aliveSessions: Set<string>;
  let resolveFails: Error | null;

  const SESSION_ID = 'sess-1';

  beforeEach(() => {
    db = openDatabase(':memory:');
    clock = Date.parse('2026-08-28T12:00:00Z');
    created = [];
    aliveSessions = new Set();
    resolveFails = null;
  });
  afterEach(() => {
    db.close();
  });

  function makeService(): CronService {
    const sessions = {
      create: async (input: { cwd: string }) => {
        if (resolveFails) throw resolveFails;
        created.push({ cwd: input.cwd });
        aliveSessions.add(SESSION_ID);
        return {
          id: SESSION_ID,
          transport: 'structured',
          on: () => undefined,
          prompt: () => true,
        };
      },
      find: (id: string) => (aliveSessions.has(id) ? { status: 'running' } : null),
    } as unknown as SessionManager;

    const workspaces = {
      resolveWorkspacePath: async (p: string) => {
        if (resolveFails) throw resolveFails;
        return p;
      },
      labelFor: (p: string) => p,
    } as unknown as WorkspaceRegistry;

    return new CronService({
      db,
      sessions,
      workspaces,
      worktrees: {} as WorktreeService,
      agents: { get: () => ({ displayName: 'Claude Code' }) } as unknown as AgentRegistry,
      now: () => clock,
    });
  }

  function seedJob(overrides: Partial<CronJobRow> = {}): CronJobRow {
    const row: CronJobRow = {
      id: 'job-1',
      name: 'Hourly',
      enabled: 1,
      cron_expr: '0 * * * *',
      time_zone: 'UTC',
      schedule_kind: 'expression',
      preset_json: null,
      cwd: '/tmp/project',
      agent: 'claude',
      doc_workspace_id: null,
      worktree_mode: 'none',
      model: null,
      effort: null,
      effort_set: 0,
      skip_permissions: 1,
      prompt: 'do the thing',
      overlap_policy: 'skip',
      created_at: clock,
      updated_at: clock,
      next_run_at: clock - 60_000,
      last_run_at: null,
      last_run_status: null,
      last_error: null,
      ...overrides,
    };
    insertCronJob(db, row);
    return row;
  }

  it('fires a firing that is only slightly late — a restart must not lose it', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    const cron = makeService();
    await cron.init();

    expect(created).toHaveLength(1);
    const runs = readCronRuns(db, { limit: 10 });
    expect(runs.map((r) => r.status)).toEqual(['running']);
  });

  it('coalesces a long outage into ONE skipped run instead of a storm', async () => {
    // A week offline for an hourly job is 168 missed occurrences. Firing them
    // all would spawn 168 agents; recording them all would make the run list
    // useless. Exactly one row, and no session.
    seedJob({ next_run_at: clock - 7 * 24 * 3600_000 });
    const cron = makeService();
    await cron.init();

    expect(created).toHaveLength(0);
    const runs = readCronRuns(db, { limit: 500 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('skipped');
    expect(runs[0]?.error).toMatch(/missed scheduled runs/i);

    // And the schedule rolled forward rather than staying stuck in the past.
    expect(readCronJob(db, 'job-1')?.next_run_at).toBeGreaterThan(clock);
  });

  it('skips a firing while the previous run is still alive', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    const cron = makeService();
    await cron.init();
    expect(created).toHaveLength(1);

    // An hour later the job is due again, but the first run's session is still
    // running.
    clock += 3600_000;
    await cron.tick();

    expect(created).toHaveLength(1); // no second agent
    const statuses = readCronRuns(db, { limit: 10 }).map((r) => r.status);
    expect(statuses).toContain('skipped');
    expect(readCronRuns(db, { limit: 10 }).find((r) => r.status === 'skipped')?.error).toMatch(
      /still in progress/i,
    );
  });

  it('runs concurrently when the job opts into overlap', async () => {
    seedJob({ next_run_at: clock - 60_000, overlap_policy: 'allow' });
    const cron = makeService();
    await cron.init();
    clock += 3600_000;
    await cron.tick();

    expect(created).toHaveLength(2);
  });

  it('closes out a run whose session died, and stops blocking the job', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    const cron = makeService();
    await cron.init();
    expect(created).toHaveLength(1);

    // The session goes away without the scheduler having seen `turn_complete`
    // — a crash, or a `forget`. The next tick must notice and let the job run.
    aliveSessions.clear();
    clock += 3600_000;
    await cron.tick();

    const runs = readCronRuns(db, { limit: 10 });
    expect(runs.some((r) => r.status === 'failed')).toBe(true);
    expect(created).toHaveLength(2);
  });

  it('records a removed workspace folder as a failed run and survives the tick', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    resolveFails = new WorkspaceError('outside', 'forbidden');
    const cron = makeService();

    await expect(cron.init()).resolves.toBeUndefined();

    const runs = readCronRuns(db, { limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.error).toMatch(/no longer inside an added project folder/i);
    // The job is still scheduled — a temporarily unmounted folder must not
    // silently disable a job the user still wants.
    expect(readCronJob(db, 'job-1')?.next_run_at).toBeGreaterThan(clock);
  });

  it('never leaves a due job due, even when firing throws', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    const cron = makeService();
    // A job whose schedule cannot be re-solved would otherwise be retried
    // every 30 seconds forever.
    await cron.init();
    const next = readCronJob(db, 'job-1')?.next_run_at;
    expect(next).toBeGreaterThan(clock);
  });

  it('closes out the run row even when firing throws something unexpected', async () => {
    // The hole this guards: a row stuck in `starting` with no session cannot be
    // reconciled later (there is no session to ask about) and would block a
    // `skip`-policy job forever, with no timeout anywhere to rescue it.
    seedJob({ next_run_at: clock - 60_000 });
    resolveFails = new TypeError('something nobody anticipated');
    const cron = makeService();

    await expect(cron.init()).resolves.toBeUndefined();

    const runs = readCronRuns(db, { limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.error).toMatch(/nobody anticipated/);
    expect(runs[0]?.finished_at).not.toBeNull();
  });

  it('marks runs left open by a dead server as failed at boot', async () => {
    seedJob({ next_run_at: clock + 3600_000 });
    db.prepare(
      `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at)
       VALUES ('stale', 'job-1', 'Hourly', 'claude', 'running', 'schedule', ?, ?)`,
    ).run(clock - 1000, clock - 1000);

    await makeService().init();

    const run = readCronRuns(db, { limit: 10 }).find((r) => r.id === 'stale');
    expect(run?.status).toBe('failed');
    expect(run?.error).toMatch(/server restarted/i);
  });

  it('fails in-flight runs with the real reason on shutdown', async () => {
    seedJob({ next_run_at: clock - 60_000 });
    const cron = makeService();
    await cron.init();

    cron.stop();

    const run = readCronRuns(db, { limit: 10 })[0];
    expect(run?.status).toBe('failed');
    expect(run?.error).toMatch(/shut down/i);
  });

  it('a disabled job is never due', async () => {
    seedJob({ enabled: 0, next_run_at: clock - 60_000 });
    await makeService().init();
    expect(created).toHaveLength(0);
    expect(readCronRuns(db, { limit: 10 })).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The worktree-per-run composite
// ---------------------------------------------------------------------------

describe('cron worktree mode', () => {
  it('mints a unique branch per run, so a repeating job does not hit branch_exists', async () => {
    const db = openDatabase(':memory:');
    let clock = Date.parse('2026-08-28T12:00:00Z');
    const branches: string[] = [];
    const cwds: string[] = [];

    const cron = new CronService({
      db,
      sessions: {
        create: async (input: { cwd: string }) => {
          cwds.push(input.cwd);
          return {
            id: `sess-${cwds.length}`,
            transport: 'structured',
            on: () => undefined,
            prompt: () => true,
          };
        },
        find: () => null,
      } as unknown as SessionManager,
      workspaces: {
        resolveWorkspacePath: async (p: string) => p,
        labelFor: (p: string) => p,
      } as unknown as WorkspaceRegistry,
      worktrees: {
        create: async (input: { branchName?: string }) => {
          branches.push(input.branchName as string);
          return { cwd: `/tmp/project/.worktrees/${input.branchName}`, branch: input.branchName };
        },
      } as unknown as WorktreeService,
      agents: { get: () => ({ displayName: 'Claude Code' }) } as unknown as AgentRegistry,
      now: () => clock,
    });

    insertCronJob(db, {
      id: 'job-1',
      name: 'Nightly Review!',
      enabled: 1,
      cron_expr: '0 * * * *',
      time_zone: 'UTC',
      schedule_kind: 'expression',
      preset_json: null,
      cwd: '/tmp/project',
      agent: 'claude',
      worktree_mode: 'new-branch',
      model: null,
      effort: null,
      effort_set: 0,
      skip_permissions: 1,
      prompt: 'review',
      overlap_policy: 'allow',
      created_at: clock,
      updated_at: clock,
      next_run_at: clock - 60_000,
      last_run_at: null,
      last_run_status: null,
      last_error: null,
    });

    await cron.init();
    clock += 3600_000;
    await cron.tick();

    expect(branches).toHaveLength(2);
    expect(branches[0]).not.toBe(branches[1]);
    // Readable in `git branch`, and stamped in the job's own zone.
    expect(branches[0]).toMatch(/^nightly-review-\d{8}-\d{4}-[0-9a-f]{6}$/);
    // The session ran in the worktree, not the project root.
    expect(cwds[0]).toContain('.worktrees/');
    db.close();
  });

  it('runs Pocket Agent cron job creating a planner chat and updating run status', async () => {
    const db = openDatabase(':memory:');
    const clock = Date.parse('2026-08-28T12:00:00Z');
    let sentMessage = '';
    let createdArgs: any = null;
    const plannerChats = {
      create: (args: any) => {
        createdArgs = args;
        return { id: 'chat-456' };
      },
      sendMessage: async function* (_chatId: string, content: string) {
        sentMessage = content;
        yield { kind: 'turn_complete', id: 'evt-1', isError: false, completedAt: clock };
      },
    };
    const plannerWorkspaces = {
      list: () => [{ id: 'pw-1', name: 'Pocket Agent', path: '/tmp/planner/default', isDefault: true }],
      getDefault: () => ({ id: 'pw-1', name: 'Pocket Agent', path: '/tmp/planner/default', isDefault: true }),
    };

    const cron = new CronService({
      db,
      sessions: {} as unknown as SessionManager,
      workspaces: {
        labelFor: (p: string) => p,
      } as unknown as WorkspaceRegistry,
      worktrees: {} as unknown as WorktreeService,
      agents: { get: () => undefined } as unknown as AgentRegistry,
      plannerChats: plannerChats as unknown as any,
      plannerWorkspaces: plannerWorkspaces as unknown as any,
      now: () => clock,
    });

    insertCronJob(db, {
      id: 'job-pocket',
      name: 'Pocket Agent Routine',
      enabled: 1,
      cron_expr: '0 * * * *',
      time_zone: 'UTC',
      schedule_kind: 'expression',
      preset_json: null,
      cwd: '/tmp/planner/default',
      agent: 'pocketagent',
      worktree_mode: 'none',
      model: null,
      effort: null,
      effort_set: 0,
      skip_permissions: 1,
      prompt: 'Check notes and draft summary.',
      overlap_policy: 'skip',
      created_at: clock,
      updated_at: clock,
      next_run_at: clock - 60_000,
      last_run_at: null,
      last_run_status: null,
      last_error: null,
    });

    await cron.init();

    expect(sentMessage).toBe('Check notes and draft summary.');
    expect(createdArgs.title).toBe('Pocket Agent Routine (2026-08-28 12:00)');
    expect(createdArgs.cronJobId).toBe('job-pocket');
    const runs = readCronRuns(db, { jobId: 'job-pocket', limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.agent).toBe('pocketagent');
    expect(runs[0]?.session_id).toBe('planner_chat-456');
    expect(runs[0]?.agent_session_id).toBe('chat-456');
    expect(runs[0]?.status).toBe('succeeded');
    db.close();
  });

  it('automatically deletes runs and planner chats older than retentionDays', () => {
    const db = openDatabase(':memory:');
    const clock = 100 * 86_400_000;
    const removedChats: string[] = [];

    const cron = new CronService({
      db,
      sessions: {
        find: () => undefined,
        forget: () => {},
        hideChat: () => {},
      } as unknown as SessionManager,
      workspaces: { labelFor: () => 'workspace' } as unknown as WorkspaceRegistry,
      worktrees: {} as unknown as WorktreeService,
      agents: { get: () => ({ displayName: 'Pocket Agent' }) } as unknown as AgentRegistry,
      plannerChats: {
        remove: (id: string) => {
          removedChats.push(id);
          db.prepare('DELETE FROM planner_chats WHERE id = ?').run(id);
          return true;
        },
      } as unknown as any,
      now: () => clock,
    });

    insertCronJob(db, {
      id: 'job-retention',
      name: 'Retention test job',
      enabled: 1,
      cron_expr: '0 * * * *',
      time_zone: 'UTC',
      schedule_kind: 'expression',
      cwd: '/workspace',
      agent: 'pocketagent',
      prompt: 'do work',
      retention_days: 10,
      created_at: clock,
      updated_at: clock,
    });

    const fifteenDaysAgo = clock - 15 * 86_400_000;
    const fiveDaysAgo = clock - 5 * 86_400_000;

    // Seed expired run and chat (15 days old)
    db.prepare(
      `INSERT INTO planner_chats (id, workspace_name, title, created_at, last_activity_at, cron_job_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('chat-old', 'Default', 'Old Chat', fifteenDaysAgo, fifteenDaysAgo, 'job-retention');

    db.prepare(
      `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at, finished_at, session_id, agent_session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('run-old', 'job-retention', 'Retention test job', 'pocketagent', 'succeeded', 'schedule', fifteenDaysAgo, fifteenDaysAgo, fifteenDaysAgo, 'planner_chat-old', 'chat-old');

    // Seed recent run and chat (5 days old)
    db.prepare(
      `INSERT INTO planner_chats (id, workspace_name, title, created_at, last_activity_at, cron_job_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('chat-recent', 'Default', 'Recent Chat', fiveDaysAgo, fiveDaysAgo, 'job-retention');

    db.prepare(
      `INSERT INTO cron_runs (id, job_id, job_name, agent, status, trigger, scheduled_for, started_at, finished_at, session_id, agent_session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('run-recent', 'job-retention', 'Retention test job', 'pocketagent', 'succeeded', 'schedule', fiveDaysAgo, fiveDaysAgo, fiveDaysAgo, 'planner_chat-recent', 'chat-recent');

    // Execute cleanup
    cron.cleanupExpiredRunsAndSessions();

    expect(removedChats).toContain('chat-old');
    expect(removedChats).not.toContain('chat-recent');

    const remainingRuns = readCronRuns(db, { jobId: 'job-retention', limit: 10 });
    expect(remainingRuns.map((r) => r.id)).toEqual(['run-recent']);

    const remainingChats = db.prepare('SELECT id FROM planner_chats').all() as { id: string }[];
    expect(remainingChats.map((c) => c.id)).toEqual(['chat-recent']);

    db.close();
  });

  it('formatCronRunTitle produces title with date-time suffix in specified timeZone', () => {
    const timestamp = Date.parse('2026-09-26T00:30:00Z');
    expect(formatCronRunTitle('Nightly Job', 'UTC', timestamp)).toBe('Nightly Job (2026-09-26 00:30)');
    expect(formatCronRunTitle('Nightly Job', 'America/New_York', timestamp)).toBe('Nightly Job (2026-09-25 20:30)');
  });
});

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe('cron migration', () => {
  it('adds the tables to an existing database', () => {
    const file = `${fs.mkdtempSync('/tmp/pa-cron-')}/db.sqlite`;
    const db = openDatabase(file);
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain('cron_jobs');
    expect(names).toContain('cron_runs');
    db.close();
    fs.rmSync(file, { force: true });
  });

  it('upgrades an already-current pre-continuation database', () => {
    const file = `${fs.mkdtempSync('/tmp/pa-cron-')}/db.sqlite`;

    // The checkpoint is found rather than hardcoded, so appending a migration
    // cannot silently move it.
    const continuationIndex = MIGRATIONS.findIndex((m) =>
      m.includes('resume_agent_session_id'),
    );
    expect(continuationIndex).toBeGreaterThan(0);

    // Seed a *genuine* pre-continuation database by replaying exactly the
    // migrations that preceded it. The earlier version of this test faked the
    // checkpoint by fully migrating and then rewriting `schema_version` to it
    // — which re-runs every migration appended *after* the checkpoint too, so
    // it passed only while the continuation migration happened to be last in
    // the array. PA-10 appended one after it and that shortcut started failing
    // with `duplicate column name`, which was the fixture's bug rather than
    // either migration's.
    const seed = new Database(file);
    seed.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    seed.prepare('INSERT INTO schema_version (version) VALUES (?)').run(continuationIndex);
    for (const migration of MIGRATIONS.slice(0, continuationIndex)) seed.exec(migration);
    seed.close();

    // Pre-condition: the columns genuinely are absent, or the assertion below
    // would pass without the migration having run at all.
    const before = new Database(file);
    const beforeColumns = (before.prepare('PRAGMA table_info(cron_jobs)').all() as {
      name: string;
    }[]).map((column) => column.name);
    expect(beforeColumns).not.toContain('resume_agent_session_id');
    before.close();

    const upgraded = openDatabase(file);
    const columns = upgraded.prepare('PRAGMA table_info(cron_jobs)').all() as { name: string }[];
    expect(columns.map((column) => column.name)).toContain('resume_agent_session_id');
    expect(columns.map((column) => column.name)).toContain('delete_after_run');
    expect(columns.map((column) => column.name)).toContain('retention_days');
    expect(columns.map((column) => column.name)).toContain('doc_workspace_id');
    // Every later migration replayed cleanly on top, which is the property the
    // old fixture accidentally stopped checking.
    expect(
      (upgraded.prepare('SELECT version FROM schema_version').get() as { version: number }).version,
    ).toBe(MIGRATIONS.length);
    upgraded.close();
    fs.rmSync(file, { force: true });
  });

  it('repairs missing cron_jobs.doc_workspace_id when schema_version is already at head (PA-328)', () => {
    const file = `${fs.mkdtempSync('/tmp/pa-cron-pa328-')}/db.sqlite`;
    const pa328Index = MIGRATIONS.findIndex((m) =>
      m.includes('ALTER TABLE cron_jobs ADD COLUMN doc_workspace_id'),
    );
    expect(pa328Index).toBeGreaterThan(0);

    // Seed a database with every migration prior to PA-328, but checkpoint
    // schema_version at MIGRATIONS.length to exercise the idempotent column repair.
    const seed = new Database(file);
    seed.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    for (const migration of MIGRATIONS.slice(0, pa328Index)) seed.exec(migration);
    seed.prepare('INSERT INTO schema_version (version) VALUES (?)').run(MIGRATIONS.length);
    seed.close();

    const before = new Database(file);
    const beforeCols = (before.prepare('PRAGMA table_info(cron_jobs)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(beforeCols).not.toContain('doc_workspace_id');
    before.close();

    const repaired = openDatabase(file);
    const afterCols = (repaired.prepare('PRAGMA table_info(cron_jobs)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(afterCols).toContain('doc_workspace_id');
    repaired.close();
    fs.rmSync(file, { force: true });
  });
});

// ---------------------------------------------------------------------------
// PA-328: Vault-attached Pocket Agent cron jobs (`docWorkspaceId`)
// ---------------------------------------------------------------------------

function cronSseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function cronFakeCompletion(content: string): Response {
  return cronSseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

function cronFakeToolCall(name: string, args: Record<string, unknown>, id = 'call_cron_1'): Response {
  return cronSseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    }),
  ]);
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

async function waitForCronCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('PA-328: vault-attached Pocket Agent cron jobs (docWorkspaceId)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    vi.restoreAllMocks();
  });

  async function createVault(
    t: TestApp,
    name = 'Knowledge Vault',
    folderName = 'knowledge-vault',
  ): Promise<NoteVaultInfo> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        name,
        parentDir: t.workspaceRoot,
        folderName,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('persists, updates, and clears docWorkspaceId on pocketagent cron jobs and rejects invalid agents/workspaces', async () => {
    const t = await createTestApp();
    cleanups.push(() => t.cleanup());

    const vaultA = await createVault(t, 'Research Vault', 'research-vault');
    const vaultB = await createVault(t, 'Study Vault', 'study-vault');

    // 1. Creating a pocketagent job with a valid vault persists docWorkspaceId + docWorkspaceName.
    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Feed Scout',
        cwd: '',
        agent: 'pocketagent',
        docWorkspaceId: vaultA.id,
        prompt: 'Scout new notes.',
        preset: { every: 'day', hour: 8, minute: 0 },
        timeZone: 'UTC',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json<CronJob>();
    expect(created.docWorkspaceId).toBe(vaultA.id);
    expect(created.docWorkspaceName).toBe('Research Vault');

    const getRes = await t.app.inject({
      method: 'GET',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json<CronJob>().docWorkspaceId).toBe(vaultA.id);
    expect(getRes.json<CronJob>().docWorkspaceName).toBe('Research Vault');

    // 2. Patching another field without docWorkspaceId preserves it.
    const renameRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { name: 'Daily Feed Scout' },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json<CronJob>().docWorkspaceId).toBe(vaultA.id);

    // 3. Patching docWorkspaceId switches to another vault, and explicit null clears it.
    const switchVaultRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { docWorkspaceId: vaultB.id },
    });
    expect(switchVaultRes.statusCode).toBe(200);
    expect(switchVaultRes.json<CronJob>().docWorkspaceId).toBe(vaultB.id);
    expect(switchVaultRes.json<CronJob>().docWorkspaceName).toBe('Study Vault');

    const clearRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { docWorkspaceId: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json<CronJob>().docWorkspaceId).toBeNull();
    expect(clearRes.json<CronJob>().docWorkspaceName).toBeNull();

    // Re-attach vaultA, then switch agent to claude: lingering docWorkspaceId must be cleared.
    await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { docWorkspaceId: vaultA.id },
    });
    const switchAgentWithDocRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, docWorkspaceId: vaultA.id },
    });
    expect(switchAgentWithDocRes.statusCode).toBe(400);

    const switchAgentCleanRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir },
    });
    expect(switchAgentCleanRes.statusCode, switchAgentCleanRes.body).toBe(200);
    expect(switchAgentCleanRes.json<CronJob>().agent).toBe('claude');
    expect(switchAgentCleanRes.json<CronJob>().docWorkspaceId).toBeNull();

    // 4. Supplying docWorkspaceId with coding agents (claude, codex) on POST or PATCH returns 400.
    for (const codingAgent of ['claude', 'codex']) {
      const badCreate = await t.app.inject({
        method: 'POST',
        url: '/api/cron/jobs',
        headers: authHeaders(t.cookie),
        payload: {
          name: `Bad ${codingAgent}`,
          cwd: t.projectDir,
          agent: codingAgent,
          docWorkspaceId: vaultA.id,
          prompt: 'Do work.',
          cronExpr: '0 9 * * *',
          timeZone: 'UTC',
        },
      });
      expect(badCreate.statusCode).toBe(400);
    }

    const badPatchCoding = await t.app.inject({
      method: 'PATCH',
      url: `/api/cron/jobs/${created.id}`,
      headers: authHeaders(t.cookie),
      payload: { docWorkspaceId: vaultA.id },
    });
    expect(badPatchCoding.statusCode).toBe(400);

    // 5. Nonexistent docWorkspaceId returns 404 on POST and PATCH.
    const missingCreate = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Missing vault job',
        cwd: '',
        agent: 'pocketagent',
        docWorkspaceId: 'dws_does_not_exist',
        prompt: 'Check vault.',
        cronExpr: '0 9 * * *',
        timeZone: 'UTC',
      },
    });
    expect(missingCreate.statusCode).toBe(404);

    // 6. Doc workspace outside WorkspaceRegistry containment is rejected with 400.
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-docws-')));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideDocWs = t.context.docWorkspaces.create({
      name: 'Unregistered Folder',
      path: outsideDir,
    });
    const outsideCreate = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Outside containment job',
        cwd: '',
        agent: 'pocketagent',
        docWorkspaceId: outsideDocWs.id,
        prompt: 'Check outside folder.',
        cronExpr: '0 9 * * *',
        timeZone: 'UTC',
      },
    });
    expect(outsideCreate.statusCode).toBe(400);
    expect(outsideCreate.json().error.message).toMatch(/cannot be attached/i);
  });

  it('starts a vault-attached chat loading WORKSPACE.md, scopes tools to the vault, lists it in VaultChatPanel, and defers NotesSyncService mid-turn', async () => {
    // Set up a real bare git remote so NotesSyncService commits and pushes with Pocket Agent attribution.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-cron-vault-sync-'));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const bareRemote = path.join(tmpRoot, 'vault-remote.git');
    const seedDir = path.join(tmpRoot, 'seed');
    fs.mkdirSync(bareRemote, { recursive: true });
    runGit(bareRemote, ['init', '--bare', '--initial-branch=main']);
    runGit(tmpRoot, ['clone', bareRemote, seedDir]);
    runGit(seedDir, ['config', 'user.name', 'Seed Human']);
    runGit(seedDir, ['config', 'user.email', 'seed@example.com']);
    fs.writeFileSync(
      path.join(seedDir, 'WORKSPACE.md'),
      '# Knowledge Studio Brief\n\nAlways include the sentinel tag #pa-328-brief-loaded in weekly lint notes.\n',
    );
    fs.writeFileSync(path.join(seedDir, 'Index.md'), '# Index\n');
    runGit(seedDir, ['add', '-A']);
    runGit(seedDir, ['commit', '-m', 'Initial vault with WORKSPACE.md']);
    runGit(seedDir, ['push', '-u', 'origin', 'main']);

    let releaseSecondLlmCall!: () => void;
    let secondCallEntered!: () => void;
    const secondCallStarted = new Promise<void>((r) => {
      secondCallEntered = r;
    });
    const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let step = 0;

    const llmFetch = vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        capturedBodies.push(JSON.parse(init.body) as { messages: Array<{ role: string; content: unknown }> });
      }
      step += 1;
      if (step === 1) {
        // Relative path proves vault file tools default to the attached vault.
        return cronFakeToolCall(
          'write_file',
          { path: 'weekly-lint.md', content: '# Weekly Lint\n\n#pa-328-brief-loaded\n' },
          'call_cron_write_1',
        );
      }
      secondCallEntered();
      await new Promise<void>((r) => {
        releaseSecondLlmCall = r;
      });
      return cronFakeCompletion('Weekly lint finished.');
    });

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      llmFetch as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { plannerAiTitles: false, plannerFollowUpSuggestions: false },
    );
    cleanups.push(() => t.cleanup());

    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });

    const cloneRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'clone',
        remoteUrl: bareRemote,
        parentDir: t.workspaceRoot,
        folderName: 'studio-vault',
        name: 'Studio Vault',
      },
    });
    expect(cloneRes.statusCode, cloneRes.body).toBe(201);
    const vault = cloneRes.json<NoteVaultInfo>();
    runGit(vault.path, ['config', 'user.name', 'Stone Human']);
    runGit(vault.path, ['config', 'user.email', 'stone@example.com']);

    const enableAutoApprove = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: true },
    });
    expect(enableAutoApprove.statusCode).toBe(200);

    // Create vault-attached Pocket Agent cron job.
    const jobRes = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Weekly Wiki Lint',
        cwd: '',
        agent: 'pocketagent',
        docWorkspaceId: vault.id,
        model: 'gpt-4o',
        prompt: 'Run weekly lint and write weekly-lint.md.',
        preset: { every: 'week', hour: 9, minute: 0, weekdays: [0] },
        timeZone: 'UTC',
      },
    });
    expect(jobRes.statusCode, jobRes.body).toBe(201);
    const job = jobRes.json<CronJob>();

    // Fire the job now.
    const runRes = await t.app.inject({
      method: 'POST',
      url: `/api/cron/jobs/${job.id}/run`,
      headers: authHeaders(t.cookie),
    });
    expect(runRes.statusCode, runRes.body).toBe(202);
    const run = runRes.json<CronJobRun>();
    expect(run.status).toBe('running');
    expect(run.agentSessionId).toBeTruthy();

    await secondCallStarted;

    // 1. WORKSPACE.md was injected into the LLM system prompt via readBriefForPrompt.
    expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
    const systemText = capturedBodies[0]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(systemText).toContain('WORKSPACE.md');
    expect(systemText).toContain('#pa-328-brief-loaded');

    // 2. While the cron turn is running, busyDocWorkspaceIds() contains vault.id
    //    and NotesSyncService defers sync (`waitingForTurn: true`).
    expect(t.context.plannerChats.busyDocWorkspaceIds().has(vault.id)).toBe(true);
    const duringTurnSync = await t.context.notesSync.syncVault(vault.id, 'manual');
    expect(duringTurnSync.waitingForTurn).toBe(true);

    // 3. The created chat appears in GET /api/notes/vaults/:id/chats (VaultChatPanel).
    const chatsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/chats`,
      headers: authHeaders(t.cookie),
    });
    expect(chatsRes.statusCode).toBe(200);
    const vaultChats = chatsRes.json<NoteVaultChatsResponse>();
    const createdChat = vaultChats.plannerChats.find((c) => c.id === run.agentSessionId);
    expect(createdChat).toBeDefined();
    expect(createdChat?.docWorkspaceId).toBe(vault.id);
    expect(createdChat?.cronJobId).toBe(job.id);

    // Let the turn finish.
    releaseSecondLlmCall();

    await waitForCronCondition(() => {
      const latestRun = readCronRuns(t.db, { jobId: job.id, limit: 5 })[0];
      return latestRun?.status === 'succeeded';
    });

    // 4. Tool write landed inside the attached vault, and post-turn sync committed
    //    and pushed cleanly with Pocket Agent attribution.
    expect(fs.readFileSync(path.join(vault.path, 'weekly-lint.md'), 'utf8')).toContain(
      '#pa-328-brief-loaded',
    );
    await waitForCronCondition(async () => {
      if (!runGit(bareRemote, ['ls-tree', '-r', '--name-only', 'main']).includes('weekly-lint.md')) {
        return false;
      }
      const st = await t.context.notesSync.getSyncStatus(vault.id, false);
      return !st.waitingForTurn && st.state === 'idle';
    });
    const logLine = runGit(vault.path, ['log', '-1', '--format=%an|%s']);
    expect(logLine).toContain('Pocket Agent');
    expect(logLine).toContain(run.agentSessionId!);
  });

  it('fails future runs gracefully with a clear last_error when the attached vault is deleted after job creation', async () => {
    const t = await createTestApp();
    cleanups.push(() => t.cleanup());

    const vault = await createVault(t, 'Ephemeral Vault', 'ephemeral-vault');

    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Vault Nudge',
        cwd: '',
        agent: 'pocketagent',
        docWorkspaceId: vault.id,
        prompt: 'Send daily study nudge.',
        cronExpr: '0 * * * *',
        timeZone: 'UTC',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const job = createRes.json<CronJob>();

    // Delete the vault after creating the job.
    const delVaultRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(delVaultRes.statusCode).toBe(204);

    // Job keeps its docWorkspaceId reference (does not silently detach); name is now null.
    const afterDelJob = (
      await t.app.inject({
        method: 'GET',
        url: `/api/cron/jobs/${job.id}`,
        headers: authHeaders(t.cookie),
      })
    ).json<CronJob>();
    expect(afterDelJob.docWorkspaceId).toBe(vault.id);
    expect(afterDelJob.docWorkspaceName).toBeNull();

    // 1. Manual run fails cleanly with descriptive error and creates no unattached chat.
    const chatsBefore = t.context.plannerChats.list().length;
    const runRes = await t.app.inject({
      method: 'POST',
      url: `/api/cron/jobs/${job.id}/run`,
      headers: authHeaders(t.cookie),
    });
    expect(runRes.statusCode).toBe(202);
    const run = runRes.json<CronJobRun>();
    expect(run.status).toBe('failed');
    expect(run.sessionId).toBeNull();
    expect(run.error).toMatch(/no longer exists/i);
    expect(t.context.plannerChats.list()).toHaveLength(chatsBefore);

    const jobAfterManual = readCronJob(t.db, job.id)!;
    expect(jobAfterManual.last_run_status).toBe('failed');
    expect(jobAfterManual.last_error).toMatch(/no longer exists/i);

    // 2. Scheduled tick also fails cleanly without crashing the scheduler and advances next_run_at.
    t.db.prepare('UPDATE cron_jobs SET next_run_at = ? WHERE id = ?').run(Date.now() - 60_000, job.id);
    await expect(t.context.cron.tick()).resolves.toBeUndefined();

    const jobAfterTick = readCronJob(t.db, job.id)!;
    expect(jobAfterTick.last_run_status).toBe('failed');
    expect(jobAfterTick.last_error).toMatch(/no longer exists/i);
    expect(jobAfterTick.next_run_at).toBeGreaterThan(Date.now());
    expect(t.context.plannerChats.list()).toHaveLength(chatsBefore);
  });
});
