import crypto from 'node:crypto';
import type {
  CronJob,
  CronJobRun,
  CronJobSummary,
  CronRunStatus,
  CronSchedulePreset,
} from '@pocketagent/protocol';
import { CronError, clampTitle, compileCronPreset, nextRunAt, serverTimeZone } from '@pocketagent/protocol';
import type { CronJobRow, CronRunRow, Db } from '../db/index.js';
import {
  deleteCronJob,
  deleteCronRunsForJob,
  insertCronJob,
  insertCronRun,
  markStaleCronRunsFailed,
  pruneOldCronRuns,
  readActiveCronRuns,
  readCronJob,
  readCronJobs,
  readCronRun,
  readCronRuns,
  readDueCronJobs,
  updateCronJob,
  updateCronRun,
} from '../db/index.js';
import type { SessionManager, StructuredLikeSession } from '../sessions/manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import type { WorktreeService } from '../git/worktree.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { DocWorkspaceService } from '../doc-workspaces/index.js';
import type { RunSink, RunSpec } from '../runs/executor.js';
import { RunExecutor, mintBranchName } from '../runs/executor.js';

/**
 * How often to look for due jobs.
 *
 * Not 60s: with a minute-long tick phased to boot time, a job set for :00 is
 * systematically up to a minute late. Not 15s (matching `SWEEP_INTERVAL_MS`):
 * cron's finest granularity is a minute, so a faster tick buys nothing while
 * each tick may spawn an agent. 30s bounds lateness at 30s and divides a
 * minute, so the phase error does not wander.
 */
const TICK_INTERVAL_MS = 30_000;

/**
 * How late a due firing may be and still run.
 *
 * This is the whole catch-up policy, and it exists to discriminate a blip from
 * an outage. A `systemctl restart` at 08:59:58 must not lose the 09:00 daily
 * run; a week offline must not detonate into 168 hourly runs at boot. Anything
 * later than this is coalesced into a single `skipped` row and the schedule
 * rolls forward from now.
 */
const CATCH_UP_GRACE_MS = 60 * 60_000;

/** Run rows kept per job. Per-job so a frequent job cannot evict a rare one's history. */
const KEEP_RUNS_PER_JOB = 50;

export class CronServiceError extends Error {
  override readonly name = 'CronServiceError';
  constructor(
    message: string,
    readonly code:
      | 'not_found'
      | 'run_in_progress'
      | 'invalid_schedule'
      | 'unsatisfiable_schedule'
      | 'unknown_agent'
      | 'unsupported_transport'
      | 'unknown_time_zone'
      | 'invalid_doc_workspace',
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface CronServiceOptions {
  db: Db;
  sessions: SessionManager;
  workspaces: WorkspaceRegistry;
  worktrees: WorktreeService;
  agents: AgentRegistry;
  plannerWorkspaces?: PlannerWorkspaceRegistry;
  plannerChats?: PlannerChatService;
  docWorkspaces?: Pick<DocWorkspaceService, 'get'> & {
    getLight?: DocWorkspaceService['getLight'];
  };
  logger?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  /** Injectable for tests, so schedule behaviour is checkable without waiting. */
  now?: () => number;
}

/** The fields a create/update accepts, already normalized by the route. */
export interface CronJobSpec {
  name: string;
  enabled: boolean;
  schedule: { kind: 'preset'; preset: CronSchedulePreset } | { kind: 'expression'; cronExpr: string };
  timeZone: string;
  cwd: string;
  agent: string;
  /** PA-328: Optional attached Notes vault / document workspace id (Pocket Agent only). */
  docWorkspaceId?: string | null;
  worktreeMode: 'none' | 'new-branch' | 'current-branch';
  model: string | null;
  /** Absent means "use the agent's cached default"; present-and-null means "the model's own default". */
  effort?: string | null;
  skipPermissions: boolean;
  prompt: string;
  overlapPolicy: 'skip' | 'allow';
  retentionDays?: number;
}

export interface LimitContinuationSpec {
  sessionId: string;
  cwd: string;
  agent: string;
  agentSessionId: string;
  resetsAt: number;
}

/**
 * Runs saved jobs on a schedule.
 *
 * Modelled on `SessionManager`'s sweep timer rather than on a chain of
 * `setTimeout(nextRunAt - now)`: a single long timer is exactly what a laptop
 * suspend or an NTP step breaks silently, and Node makes no promises about
 * very long timers across a suspend. A fixed poll comparing against the clock
 * recovers from both for free — a forward clock jump is indistinguishable from
 * the server having been down, which is why there is one catch-up policy here
 * and not two.
 */
export class CronService {
  private timer: NodeJS.Timeout | null = null;
  private readonly db: Db;
  /** Guards against a slow tick overlapping the next one. */
  private ticking = false;
  /**
   * The shared worktree → session → prompt composite.
   *
   * Constructed here rather than injected, because the only state it holds is
   * its own set of in-flight watchers and `abandonAll()` must not settle
   * another service's runs. One executor per service is the correct
   * granularity, not one per process.
   */
  private readonly executor: RunExecutor;
  /** PA-199: observers attached to resumed Pocket Agent cron runs (`reattachResumedPocketChat`). */
  private readonly resumedPlannerDisposers = new Map<string, () => void>();
  /** PA-199: predicate set by the durable-turns coordinator so `reconcileActiveRuns` skips runs queued for re-activation. */
  private isRunPendingReactivation: (runId: string) => boolean = () => false;

  constructor(private readonly opts: CronServiceOptions) {
    this.db = opts.db;
    this.executor = new RunExecutor({
      sessions: opts.sessions,
      workspaces: opts.workspaces,
      worktrees: opts.worktrees,
      ...(opts.plannerChats !== undefined ? { plannerChats: opts.plannerChats } : {}),
      label: 'cron run',
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
  }

  setPendingReactivationChecker(fn: (runId: string) => boolean): void {
    this.isRunPendingReactivation = fn;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Reconcile against reality, then start ticking.
   *
   * Must run *after* `SessionManager.init()`: this reconciles run rows against
   * an already-reconciled session table, and its first tick can create a
   * session.
   */
  async init(opts?: { keepRunIds?: readonly string[] }): Promise<void> {
    const failed = markStaleCronRunsFailed(this.db, this.now(), opts?.keepRunIds ?? []);
    if (failed > 0) {
      this.opts.logger?.info({ failed }, 'closed out cron runs left open by a previous server');
    }

    // The expression's meaning did not change while we were down, but the
    // clock moved a lot. Re-solve every enabled job and apply the catch-up
    // policy before the first tick can fire anything.
    for (const job of readCronJobs(this.db)) {
      if (job.enabled !== 1) continue;
      this.applyCatchUpPolicy(job);
    }

    this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    this.timer.unref?.();

    // Fire immediately rather than idling up to a tick: a server booting at
    // 09:00:05 with a 09:00 job should not wait until 09:00:35.
    await this.tick();
  }

  /**
   * PA-199 (Round 4 §3): synchronous shutdown cutoff BEFORE `browsers.shutdown()`.
   * Stops scheduling new ticks while keeping existing watchers attached so any
   * turn that finishes cleanly without error during `browsers.shutdown()` settles.
   */
  beginShutdown(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Stop scheduling and close out (or preserve, PA-199) anything in flight.
   *
   * Called *before* `SessionManager.shutdown()` so no new run can be started
   * into a manager that is tearing down. In-flight runs are failed with the
   * real reason here when durable turns is off; when preserved, watchers are
   * detached so open rows stay `running` for boot re-activation.
   */
  stop(opts?: { preserveInFlight?: boolean }): void {
    this.beginShutdown();
    for (const dispose of this.resumedPlannerDisposers.values()) dispose();
    this.resumedPlannerDisposers.clear();
    if (opts?.preserveInFlight) {
      this.executor.detachAll();
    } else {
      this.executor.abandonAll('The server shut down while this run was in progress.');
    }
  }

  /** PA-199: re-attach `RunExecutor` watcher for a re-activated cron coding session. */
  reattachResumedSession(runId: string, session: StructuredLikeSession): void {
    const run = readCronRun(this.db, runId);
    if (!run || (run.status !== 'starting' && run.status !== 'running')) return;
    const sink = this.resumedSinkFor(run);
    this.executor.attachSessionWatcher(runId, session, sink);
  }

  /** PA-199 (Round 4 §4): detach a resumed session watcher without settling. */
  detachResumedSession(runId: string): void {
    this.executor.detachRun(runId);
  }

  /** PA-199: re-attach observer for a re-activated Pocket Agent cron run. */
  reattachResumedPocketChat(runId: string, chatId: string): void {
    const run = readCronRun(this.db, runId);
    const plannerChats = this.opts.plannerChats;
    if (!run || !plannerChats || (run.status !== 'starting' && run.status !== 'running')) return;
    this.resumedPlannerDisposers.get(runId)?.();
    this.inFlightPlannerRuns.add(runId);
    let settled = false;
    const unsubscribe = plannerChats.observe(chatId, (event) => {
      if (settled || event.kind !== 'turn_complete') return;
      if (plannerChats.wasPreservedOnShutdown?.(chatId)) return;
      settled = true;
      this.inFlightPlannerRuns.delete(runId);
      this.resumedPlannerDisposers.get(runId)?.();
      this.resumedPlannerDisposers.delete(runId);
      const current = readCronRun(this.db, runId);
      if (!current || (current.status !== 'starting' && current.status !== 'running')) return;
      const status: CronRunStatus = event.isError ? 'failed' : 'succeeded';
      const error = event.isError ? 'The agent reported an error.' : null;
      updateCronRun(this.db, runId, { status, error, finished_at: this.now() });
      if (run.job_id !== null) {
        updateCronJob(this.db, run.job_id, {
          last_run_at: run.started_at,
          last_run_status: status,
          last_error: error,
        });
      }
    });
    this.resumedPlannerDisposers.set(runId, unsubscribe);
  }

  /** PA-199 (R3-5): detach a previously attached Pocket Agent cron observer without settling. */
  detachResumedPocketChat(runId: string): void {
    this.resumedPlannerDisposers.get(runId)?.();
    this.resumedPlannerDisposers.delete(runId);
    this.inFlightPlannerRuns.delete(runId);
  }

  /** PA-199: close out a cron run that could not be re-activated at boot. */
  failRunAtBoot(runId: string, reason: string): void {
    this.resumedPlannerDisposers.get(runId)?.();
    this.resumedPlannerDisposers.delete(runId);
    this.inFlightPlannerRuns.delete(runId);
    this.executor.detachRun(runId);
    const run = readCronRun(this.db, runId);
    if (!run) return;
    if (run.status !== 'starting' && run.status !== 'running') return;
    updateCronRun(this.db, runId, { status: 'failed', error: reason, finished_at: this.now() });
    if (run.job_id !== null) {
      updateCronJob(this.db, run.job_id, {
        last_run_at: run.started_at,
        last_run_status: 'failed',
        last_error: reason,
      });
    }
  }

  private resumedSinkFor(run: CronRunRow): RunSink {
    return {
      onCwd: (cwd) => {
        updateCronRun(this.db, run.id, { cwd });
      },
      onSessionStarted: (sessionId) => {
        updateCronRun(this.db, run.id, { status: 'running', session_id: sessionId });
      },
      onAgentSessionId: (agentSessionId) => {
        updateCronRun(this.db, run.id, { agent_session_id: agentSessionId });
      },
      onSettled: (status, error) => {
        const current = readCronRun(this.db, run.id);
        if (!current || (current.status !== 'starting' && current.status !== 'running')) return;
        updateCronRun(this.db, run.id, { status, error, finished_at: this.now() });
        if (run.job_id !== null) {
          updateCronJob(this.db, run.job_id, {
            last_run_at: run.started_at,
            last_run_status: status,
            last_error: error,
          });
        }
      },
    };
  }

  // -------------------------------------------------------------------------
  // Scheduling
  // -------------------------------------------------------------------------

  /**
   * Solve the next firing for a job, or `null` if it can never fire again.
   *
   * Throws `CronServiceError` for a schedule that cannot even be parsed, which
   * only happens for a row written before a validation gap was closed — the
   * routes reject bad input long before it reaches here.
   */
  private solve(job: Pick<CronJobRow, 'cron_expr' | 'time_zone'>, from: number): number | null {
    try {
      return nextRunAt(job.cron_expr, from, job.time_zone);
    } catch (err) {
      if (err instanceof CronError) {
        throw new CronServiceError(err.message, 'invalid_schedule');
      }
      throw err;
    }
  }

  /**
   * Decide what to do about a job whose `next_run_at` is already in the past.
   *
   * Deliberately coalescing: recording every dropped occurrence would just
   * move the storm from processes into rows, and make the run list useless at
   * exactly the moment someone wants to read it.
   */
  private applyCatchUpPolicy(job: CronJobRow): void {
    const now = this.now();

    if (job.next_run_at === null) {
      // Never scheduled, or previously unsatisfiable. Try again from now.
      this.writeNextRun(job, now);
      return;
    }
    if (job.next_run_at > now) return;

    const lateBy = now - job.next_run_at;
    if (lateBy <= CATCH_UP_GRACE_MS) return; // The next tick fires it, once.

    const missedFrom = new Date(job.next_run_at).toISOString();
    const message =
      `Missed scheduled runs between ${missedFrom} and now while the server was not running; ` +
      `skipped rather than running them all at once.`;
    this.recordSkippedRun(job, job.next_run_at, message);
    this.writeNextRun(job, now, { lastError: message });
  }

  private writeNextRun(
    job: Pick<CronJobRow, 'id' | 'cron_expr' | 'time_zone'>,
    from: number,
    extra?: { lastError?: string | null },
  ): void {
    let next: number | null = null;
    let error: string | null | undefined = extra?.lastError;
    try {
      next = this.solve(job, from);
      if (next === null && error === undefined) {
        error = 'This schedule has no future run.';
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    updateCronJob(this.db, job.id, {
      next_run_at: next,
      ...(error !== undefined ? { last_error: error } : {}),
    });
  }

  /** Recompute a job's schedule after it was created, edited, or re-enabled. */
  jobChanged(id: string): void {
    const job = readCronJob(this.db, id);
    if (job === null) return;
    if (job.enabled !== 1) {
      updateCronJob(this.db, id, { next_run_at: null });
      return;
    }
    this.writeNextRun(job, this.now(), { lastError: null });
  }

  // -------------------------------------------------------------------------
  // The tick
  // -------------------------------------------------------------------------

  /**
   * One scheduling pass. Public so tests can drive it deterministically
   * instead of waiting 30 seconds.
   *
   * Never throws: a broken job must not starve the others, and an exception
   * out of a `setInterval` callback is an unhandled rejection.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.reconcileActiveRuns();

      const now = this.now();
      for (const job of readDueCronJobs(this.db, now)) {
        try {
          await this.fire(job, job.next_run_at ?? now);
        } catch (err) {
          this.opts.logger?.warn({ jobId: job.id, err }, 'cron job failed to fire');
          // Never leave a due job due: it would be retried every 30 seconds
          // forever.
          this.writeNextRun(job, this.now(), {
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
      }

      this.cleanupExpiredRunsAndSessions();
      pruneOldCronRuns(this.db, KEEP_RUNS_PER_JOB);
    } catch (err) {
      this.opts.logger?.warn({ err }, 'cron tick failed');
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Automatically delete runs and associated conversation sessions that have exceeded
   * their job's retention period.
   *
   * Runs on every tick. Runs and sessions are deleted once they are older than
   * `retention_days` (default 10 days). A value of 0 disables automatic expiration.
   */
  cleanupExpiredRunsAndSessions(): void {
    const now = this.now();
    const jobs = readCronJobs(this.db);
    for (const job of jobs) {
      const retentionDays = job.retention_days ?? 10;
      if (retentionDays <= 0) continue;
      const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;

      // 1. Find all finished runs for this job older than cutoff
      const expiredRuns = this.db
        .prepare(
          `SELECT id, session_id, agent_session_id, agent FROM cron_runs
            WHERE job_id = ?
              AND status NOT IN ('starting', 'running')
              AND started_at < ?`,
        )
        .all(job.id, cutoff) as Pick<CronRunRow, 'id' | 'session_id' | 'agent_session_id' | 'agent'>[];

      for (const run of expiredRuns) {
        if (run.agent === 'pocketagent' || run.session_id?.startsWith('planner_')) {
          const chatId =
            run.agent_session_id ??
            (run.session_id?.startsWith('planner_') ? run.session_id.slice('planner_'.length) : null);
          if (chatId) {
            if (this.opts.plannerChats) {
              try {
                this.opts.plannerChats.remove(chatId, { permanent: true });
              } catch (err) {
                this.opts.logger?.warn({ chatId, err }, 'failed to remove expired planner chat');
              }
            } else {
              this.db.prepare('DELETE FROM planner_chats WHERE id = ?').run(chatId);
            }
          }
        } else {
          if (run.session_id) {
            try {
              this.opts.sessions.forget(run.session_id);
            } catch {
              // Ignore if already deleted or unknown
            }
          }
          if (run.agent_session_id) {
            try {
              this.opts.sessions.hideChat(run.agent_session_id);
            } catch {
              // Ignore
            }
          }
        }
        this.db.prepare('DELETE FROM cron_runs WHERE id = ?').run(run.id);
      }

      // 2. Also clean up any planner_chats linked to this cron_job_id created before cutoff
      const expiredChats = this.db
        .prepare(
          `SELECT id FROM planner_chats
            WHERE cron_job_id = ?
              AND created_at < ?`,
        )
        .all(job.id, cutoff) as { id: string }[];

      for (const chat of expiredChats) {
        if (this.opts.plannerChats) {
          try {
            this.opts.plannerChats.remove(chat.id, { permanent: true });
          } catch (err) {
            this.opts.logger?.warn({ chatId: chat.id, err }, 'failed to remove expired planner chat');
          }
        } else {
          this.db.prepare('DELETE FROM planner_chats WHERE id = ?').run(chat.id);
        }
      }
    }
  }

  /** Tracks in-flight pocketagent turns by run id. */
  private readonly inFlightPlannerRuns = new Set<string>();

  /**
   * Close out runs whose session is gone.
   *
   * This is what removes the need for a "stale run" timeout. The obvious way
   * to stop a wedged run from blocking a `skip` job forever is to force-fail it
   * after N minutes, but that would kill a legitimately long agent turn — and
   * a run parked on an unanswered approval is *genuinely still running*, so
   * force-failing it is the same disrespect for an undecided decision that the
   * no-timeout-on-approvals invariant exists to prevent. Asking whether the
   * session is still alive answers the real question instead.
   */
  private reconcileActiveRuns(): void {
    for (const run of readActiveCronRuns(this.db)) {
      if (this.isRunPendingReactivation(run.id)) continue;
      if (run.agent === 'pocketagent') {
        if (this.inFlightPlannerRuns.has(run.id)) continue;
        updateCronRun(this.db, run.id, {
          status: 'failed',
          error: run.error ?? 'The Pocket Agent turn ended unexpectedly.',
          finished_at: this.now(),
        });
        if (run.job_id !== null) {
          updateCronJob(this.db, run.job_id, { last_run_status: 'failed' });
        }
        continue;
      }
      if (run.session_id === null) continue;
      if (this.executor.isAlive(run.session_id)) continue;
      updateCronRun(this.db, run.id, {
        status: 'failed',
        error: run.error ?? 'The session ended before the run completed.',
        finished_at: this.now(),
      });
      if (run.job_id !== null) {
        updateCronJob(this.db, run.job_id, { last_run_status: 'failed' });
      }
    }
  }

  private hasActiveRun(jobId: string): boolean {
    return readActiveCronRuns(this.db, jobId).some((run) => {
      if (this.isRunPendingReactivation(run.id)) return true;
      if (run.agent === 'pocketagent') {
        return this.inFlightPlannerRuns.has(run.id);
      }
      // A null session id means still mid-composite, which counts as active:
      // nothing may escape `startRun` with the row open, so this is a run that
      // has not finished resolving a directory or creating a session yet.
      return run.session_id === null || this.executor.isAlive(run.session_id);
    });
  }

  private async fire(job: CronJobRow, scheduledFor: number): Promise<void> {
    if (job.overlap_policy === 'skip' && this.hasActiveRun(job.id)) {
      this.recordSkippedRun(job, scheduledFor, 'The previous run was still in progress.');
      this.writeNextRun(job, this.now());
      return;
    }
    await this.startRun(job, scheduledFor, 'schedule');
    if (job.delete_after_run === 1) {
      // The run row survives through ON DELETE SET NULL; only this temporary
      // schedule disappears, so a failed continuation remains auditable.
      deleteCronJob(this.db, job.id);
      return;
    }
    this.writeNextRun(job, this.now());
  }

  // -------------------------------------------------------------------------
  // Running a job
  // -------------------------------------------------------------------------

  /**
   * Record a run, then hand it to the shared executor or drive Pocket Agent directly.
   *
   * The run row is inserted *first*, so nothing can happen unrecorded, and the
   * sink below is the only thing that writes to it afterwards. Every failure
   * closes that row out rather than throwing, because a background job has
   * nobody to show an exception to — the run list is the only place a failure
   * can surface. `RunExecutor.start` guarantees exactly one `onSettled`, so
   * this method never has to reason about whether a row is still open.
   */
  private async startRun(
    job: CronJobRow,
    scheduledFor: number,
    trigger: 'schedule' | 'manual',
  ): Promise<CronRunRow> {
    const runId = crypto.randomUUID();
    const startedAt = this.now();

    insertCronRun(this.db, {
      id: runId,
      job_id: job.id,
      job_name: job.name,
      agent: job.agent,
      status: 'starting',
      trigger,
      scheduled_for: scheduledFor,
      started_at: startedAt,
      finished_at: null,
      session_id: null,
      agent_session_id: null,
      cwd: null,
      error: null,
    });

    if (job.agent === 'pocketagent') {
      return this.startPlannerRun(runId, job, startedAt);
    }

    const sink: RunSink = {
      onCwd: (cwd) => {
        updateCronRun(this.db, runId, { cwd });
      },
      onSessionStarted: (sessionId) => {
        updateCronRun(this.db, runId, { status: 'running', session_id: sessionId });
        updateCronJob(this.db, job.id, {
          last_run_at: startedAt,
          last_run_status: 'running',
          last_error: null,
        });
      },
      onAgentSessionId: (agentSessionId) => {
        updateCronRun(this.db, runId, { agent_session_id: agentSessionId });
      },
      onSettled: (status, error) => {
        updateCronRun(this.db, runId, { status, error, finished_at: this.now() });
        // `last_run_at` is set here as well as in `onSessionStarted` because a
        // failure before the session existed never reached that callback, and a
        // job that failed at 09:00 still ran at 09:00. After a successful start
        // this rewrites the same value.
        updateCronJob(this.db, job.id, {
          last_run_at: startedAt,
          last_run_status: status,
          last_error: error,
        });
      },
    };

    await this.executor.start(
      runId,
      { ...this.specFor(job, scheduledFor), turnOrigin: { origin: 'cron', cronRunId: runId } },
      sink,
    );
    return readCronRun(this.db, runId) as CronRunRow;
  }

  private async startPlannerRun(
    runId: string,
    job: CronJobRow,
    startedAt: number,
  ): Promise<CronRunRow> {
    const plannerChats = this.opts.plannerChats;
    const plannerWorkspaces = this.opts.plannerWorkspaces;

    if (!plannerChats || !plannerWorkspaces) {
      const error = 'Pocket Agent service is not configured.';
      updateCronRun(this.db, runId, { status: 'failed', error, finished_at: this.now() });
      updateCronJob(this.db, job.id, {
        last_run_at: startedAt,
        last_run_status: 'failed',
        last_error: error,
      });
      return readCronRun(this.db, runId) as CronRunRow;
    }

    const ws = plannerWorkspaces.list().find((w) => w.path === job.cwd || w.id === job.cwd)
      ?? plannerWorkspaces.getDefault();

    if (!ws) {
      const error = 'No Pocket Agent workspace available.';
      updateCronRun(this.db, runId, { status: 'failed', error, finished_at: this.now() });
      updateCronJob(this.db, job.id, {
        last_run_at: startedAt,
        last_run_status: 'failed',
        last_error: error,
      });
      return readCronRun(this.db, runId) as CronRunRow;
    }

    const unattendedProblem =
      plannerChats.checkUnattendedModel?.({
        workspaceId: ws.id,
        modelId: job.model ?? null,
        noun: 'scheduled',
      }) ?? null;
    if (unattendedProblem !== null) {
      updateCronRun(this.db, runId, { status: 'failed', error: unattendedProblem, finished_at: this.now() });
      updateCronJob(this.db, job.id, {
        last_run_at: startedAt,
        last_run_status: 'failed',
        last_error: unattendedProblem,
      });
      return readCronRun(this.db, runId) as CronRunRow;
    }

    let attachedDocWorkspaceId: string | null = null;
    if (job.doc_workspace_id) {
      const docWs =
        this.opts.docWorkspaces?.getLight?.(job.doc_workspace_id) ??
        this.opts.docWorkspaces?.get(job.doc_workspace_id) ??
        null;
      if (!docWs) {
        const error =
          `Attached Notes vault / document workspace (${job.doc_workspace_id}) no longer exists. ` +
          'Re-attach or clear the vault on this scheduled job before running it again.';
        updateCronRun(this.db, runId, { status: 'failed', error, finished_at: this.now() });
        updateCronJob(this.db, job.id, {
          last_run_at: startedAt,
          last_run_status: 'failed',
          last_error: error,
        });
        return readCronRun(this.db, runId) as CronRunRow;
      }
      if (typeof this.opts.workspaces.resolveWorkspacePath === 'function') {
        try {
          await this.opts.workspaces.resolveWorkspacePath(docWs.path);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          const error = `Attached Notes vault / document workspace "${docWs.name}" is unavailable: ${detail}`;
          updateCronRun(this.db, runId, { status: 'failed', error, finished_at: this.now() });
          updateCronJob(this.db, job.id, {
            last_run_at: startedAt,
            last_run_status: 'failed',
            last_error: error,
          });
          return readCronRun(this.db, runId) as CronRunRow;
        }
      }
      attachedDocWorkspaceId = docWs.id;
    }

    const title = formatCronRunTitle(job.name, job.time_zone, startedAt);
    let chat: ReturnType<PlannerChatService['create']>;
    try {
      chat = plannerChats.create({
        workspaceId: ws.id,
        ...(attachedDocWorkspaceId !== null ? { docWorkspaceId: attachedDocWorkspaceId } : {}),
        title,
        modelId: job.model ?? undefined,
        cronJobId: job.id,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      updateCronRun(this.db, runId, { status: 'failed', error, finished_at: this.now() });
      updateCronJob(this.db, job.id, {
        last_run_at: startedAt,
        last_run_status: 'failed',
        last_error: error,
      });
      return readCronRun(this.db, runId) as CronRunRow;
    }

    // Record session and agent session ids matching chat.id
    updateCronRun(this.db, runId, {
      status: 'running',
      session_id: `planner_${chat.id}`,
      agent_session_id: chat.id,
      cwd: ws.path,
    });
    updateCronJob(this.db, job.id, {
      last_run_at: startedAt,
      last_run_status: 'running',
      last_error: null,
    });

    this.inFlightPlannerRuns.add(runId);

    // Run the turn asynchronously
    (async () => {
      let turnFailed = false;
      let turnError: string | null = null;
      try {
        const stream = plannerChats.sendMessage(chat.id, job.prompt, {
          modelId: job.model ?? undefined,
          origin: 'cron',
          cronRunId: runId,
        });
        for await (const event of stream) {
          if (event.kind === 'turn_complete') {
            if (event.isError) {
              turnFailed = true;
              turnError = 'The agent reported an error.';
            }
          }
        }
      } catch (err) {
        turnFailed = true;
        turnError = err instanceof Error ? err.message : String(err);
      } finally {
        this.inFlightPlannerRuns.delete(runId);
        // PA-199: leave the run row open (`running`) ONLY if this chat's turn
        // was actually cut off and preserved by `plannerChats.shutdown()`.
        if (!plannerChats.wasPreservedOnShutdown?.(chat.id)) {
          const status: CronRunStatus = turnFailed ? 'failed' : 'succeeded';
          updateCronRun(this.db, runId, { status, error: turnError, finished_at: this.now() });
          updateCronJob(this.db, job.id, {
            last_run_at: startedAt,
            last_run_status: status,
            last_error: turnError,
          });
        }
      }
    })();

    return readCronRun(this.db, runId) as CronRunRow;
  }

  /** A job row as the executor wants it. */
  private specFor(job: CronJobRow, scheduledFor: number): RunSpec {
    const worktree: RunSpec['worktree'] =
      job.worktree_mode === 'new-branch'
        ? {
            mode: 'new-branch',
            // Minted per run, never stored: `new` with a fixed name succeeds
            // exactly once and then throws `branch_exists` forever.
            branchName: mintBranchName(job.name, job.time_zone, scheduledFor, 'cron'),
          }
        : job.worktree_mode === 'current-branch'
          ? { mode: 'current-branch' }
          : { mode: 'none' };

    return {
      cwd: job.cwd,
      agent: job.agent,
      title: formatCronRunTitle(job.name, job.time_zone, scheduledFor),
      prompt: job.prompt,
      skipPermissions: job.skip_permissions === 1,
      model: job.model,
      // `effort_set` distinguishes "omitted" from "explicitly null"; only pass
      // the key at all when it was set.
      ...(job.effort_set === 1 ? { effort: job.effort } : {}),
      ...(job.resume_agent_session_id
        ? { resume: { agentSessionId: job.resume_agent_session_id } }
        : {}),
      worktree,
      notStructuredMessage:
        'A scheduled job needs a structured session, but a terminal one was created.',
    };
  }

  private recordSkippedRun(job: CronJobRow, scheduledFor: number, reason: string): void {
    const now = this.now();
    insertCronRun(this.db, {
      id: crypto.randomUUID(),
      job_id: job.id,
      job_name: job.name,
      agent: job.agent,
      status: 'skipped',
      trigger: 'schedule',
      scheduled_for: scheduledFor,
      started_at: now,
      finished_at: now,
      session_id: null,
      agent_session_id: null,
      cwd: null,
      error: reason,
    });
    updateCronJob(this.db, job.id, { last_run_status: 'skipped', last_error: reason });
  }

  // -------------------------------------------------------------------------
  // Public API used by the routes
  // -------------------------------------------------------------------------

  create(spec: CronJobSpec): CronJobRow {
    if (spec.docWorkspaceId && spec.agent !== 'pocketagent') {
      throw new CronServiceError(
        'docWorkspaceId is only supported for Pocket Agent (pocketagent) scheduled jobs.',
        'invalid_doc_workspace',
        400,
      );
    }
    const now = this.now();
    const cronExpr =
      spec.schedule.kind === 'preset' ? compileCronPreset(spec.schedule.preset) : spec.schedule.cronExpr;

    const id = crypto.randomUUID();
    const row: CronJobRow = {
      id,
      name: spec.name,
      enabled: spec.enabled ? 1 : 0,
      cron_expr: cronExpr,
      time_zone: spec.timeZone,
      schedule_kind: spec.schedule.kind,
      preset_json: spec.schedule.kind === 'preset' ? JSON.stringify(spec.schedule.preset) : null,
      cwd: spec.cwd,
      agent: spec.agent,
      doc_workspace_id: spec.agent === 'pocketagent' ? (spec.docWorkspaceId ?? null) : null,
      worktree_mode: spec.worktreeMode,
      model: spec.model,
      effort: spec.effort ?? null,
      effort_set: 'effort' in spec && spec.effort !== undefined ? 1 : 0,
      skip_permissions: spec.skipPermissions ? 1 : 0,
      prompt: spec.prompt,
      overlap_policy: spec.overlapPolicy,
      resume_agent_session_id: null,
      delete_after_run: 0,
      retention_days: spec.retentionDays ?? 10,
      created_at: now,
      updated_at: now,
      next_run_at: null,
      last_run_at: null,
      last_run_status: null,
      last_error: null,
    };
    insertCronJob(this.db, row);
    this.jobChanged(id);
    return readCronJob(this.db, id) as CronJobRow;
  }

  /** Schedule one automatic "continue" for a just-refused structured chat. */
  scheduleLimitContinuation(spec: LimitContinuationSpec): { scheduledFor: number } {
    const scheduledFor = spec.resetsAt + 3 * 60_000;
    if (scheduledFor <= this.now()) {
      throw new CronServiceError('That limit reset time has already passed.', 'invalid_schedule');
    }
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: serverTimeZone(),
        hourCycle: 'h23',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
      })
        .formatToParts(new Date(scheduledFor))
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)]),
    ) as Record<string, number>;
    const now = this.now();
    const id = crypto.randomUUID();
    insertCronJob(this.db, {
      id,
      name: `Continue ${spec.sessionId.slice(0, 8)} after limit reset`,
      enabled: 1,
      cron_expr: `${parts.minute} ${parts.hour} ${parts.day} ${parts.month} *`,
      time_zone: serverTimeZone(),
      schedule_kind: 'expression',
      preset_json: null,
      cwd: spec.cwd,
      agent: spec.agent,
      worktree_mode: 'none',
      model: null,
      effort: null,
      effort_set: 0,
      skip_permissions: 1,
      prompt: 'continue',
      overlap_policy: 'skip',
      resume_agent_session_id: spec.agentSessionId,
      delete_after_run: 1,
      created_at: now,
      updated_at: now,
      next_run_at: scheduledFor,
      last_run_at: null,
      last_run_status: null,
      last_error: null,
    });
    return { scheduledFor };
  }

  update(id: string, patch: Partial<CronJobSpec>): CronJobRow {
    const existing = readCronJob(this.db, id);
    if (existing === null) throw new CronServiceError('No such scheduled job.', 'not_found', 404);

    const row: Partial<CronJobRow> = { updated_at: this.now() };
    const targetAgent = patch.agent ?? existing.agent;
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.enabled !== undefined) row.enabled = patch.enabled ? 1 : 0;
    if (patch.cwd !== undefined) row.cwd = patch.cwd;
    if (patch.agent !== undefined) row.agent = patch.agent;
    if (patch.docWorkspaceId !== undefined) {
      if (patch.docWorkspaceId !== null && targetAgent !== 'pocketagent') {
        throw new CronServiceError(
          'docWorkspaceId is only supported for Pocket Agent (pocketagent) scheduled jobs.',
          'invalid_doc_workspace',
          400,
        );
      }
      row.doc_workspace_id = patch.docWorkspaceId;
    } else if (targetAgent !== 'pocketagent' && existing.doc_workspace_id !== null) {
      row.doc_workspace_id = null;
    }
    if (patch.worktreeMode !== undefined) row.worktree_mode = patch.worktreeMode;
    if (patch.model !== undefined) row.model = patch.model;
    if ('effort' in patch) {
      row.effort = patch.effort ?? null;
      row.effort_set = patch.effort === undefined ? 0 : 1;
    }
    if (patch.skipPermissions !== undefined) row.skip_permissions = patch.skipPermissions ? 1 : 0;
    if (patch.retentionDays !== undefined) row.retention_days = patch.retentionDays;
    if (patch.prompt !== undefined) row.prompt = patch.prompt;
    if (patch.overlapPolicy !== undefined) row.overlap_policy = patch.overlapPolicy;
    if (patch.timeZone !== undefined) row.time_zone = patch.timeZone;
    if (patch.schedule !== undefined) {
      row.schedule_kind = patch.schedule.kind;
      if (patch.schedule.kind === 'preset') {
        row.cron_expr = compileCronPreset(patch.schedule.preset);
        row.preset_json = JSON.stringify(patch.schedule.preset);
      } else {
        row.cron_expr = patch.schedule.cronExpr;
        // Switching to a hand-edited expression genuinely stops being "hourly
        // at :15", so the picker descriptor is dropped rather than kept stale.
        row.preset_json = null;
      }
    }

    updateCronJob(this.db, id, row);
    this.jobChanged(id);
    return readCronJob(this.db, id) as CronJobRow;
  }

  /** Deleting a job never deletes its history — see the migration comment. */
  remove(id: string): { runsKept: number } {
    const runs = readCronRuns(this.db, { jobId: id, limit: Number.MAX_SAFE_INTEGER });
    if (!deleteCronJob(this.db, id)) {
      throw new CronServiceError('No such scheduled job.', 'not_found', 404);
    }
    return { runsKept: runs.length };
  }

  clearRuns(id: string): number {
    return deleteCronRunsForJob(this.db, id);
  }

  /**
   * Fire a job right now, by hand.
   *
   * Respects the overlap policy but reports it as an error rather than writing
   * a silent `skipped` row: somebody pressed a button and deserves an answer,
   * not a shrug.
   */
  async runNow(id: string): Promise<CronRunRow> {
    const job = readCronJob(this.db, id);
    if (job === null) throw new CronServiceError('No such scheduled job.', 'not_found', 404);
    if (job.overlap_policy === 'skip' && this.hasActiveRun(job.id)) {
      throw new CronServiceError(
        'This job already has a run in progress.',
        'run_in_progress',
        409,
      );
    }
    return this.startRun(job, this.now(), 'manual');
  }

  list(): CronJobRow[] {
    return readCronJobs(this.db);
  }

  get(id: string): CronJobRow | null {
    return readCronJob(this.db, id);
  }

  runs(opts: { jobId?: string; limit: number }): CronRunRow[] {
    return readCronRuns(this.db, opts);
  }

  // -------------------------------------------------------------------------
  // DTO mapping
  // -------------------------------------------------------------------------

  toJob(row: CronJobRow): CronJob {
    const adapter = this.opts.agents.get(row.agent);
    const preset = parsePreset(row.preset_json);
    let agentDisplayName = adapter?.displayName ?? row.agent;
    let workspaceLabel = this.opts.workspaces.labelFor(row.cwd);
    if (row.agent === 'pocketagent') {
      agentDisplayName = 'Pocket Agent';
      const plannerWs = this.opts.plannerWorkspaces?.list().find((w) => w.path === row.cwd || w.id === row.cwd);
      if (plannerWs) {
        workspaceLabel = plannerWs.name;
      } else if (workspaceLabel === row.cwd) {
        workspaceLabel = 'Pocket Agent';
      }
    }
    const docWorkspaceId = row.doc_workspace_id ?? null;
    const docWorkspaceName =
      docWorkspaceId !== null
        ? (this.opts.docWorkspaces?.getLight?.(docWorkspaceId)?.name ??
          this.opts.docWorkspaces?.get(docWorkspaceId)?.name ??
          null)
        : null;
    return {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      cronExpr: row.cron_expr,
      timeZone: row.time_zone,
      schedule:
        row.schedule_kind === 'preset' && preset !== null
          ? { kind: 'preset', preset }
          : { kind: 'expression' },
      cwd: row.cwd,
      workspaceLabel,
      agent: row.agent,
      agentDisplayName,
      docWorkspaceId,
      docWorkspaceName,
      worktreeMode: row.worktree_mode as CronJob['worktreeMode'],
      model: row.model,
      ...(row.effort_set === 1 ? { effort: row.effort } : {}),
      skipPermissionsEnabled: row.skip_permissions === 1,
      prompt: row.prompt,
      overlapPolicy: row.overlap_policy as CronJob['overlapPolicy'],
      retentionDays: row.retention_days ?? 10,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastError: row.last_error,
      lastRunStatus: (row.last_run_status as CronRunStatus | null) ?? null,
    };
  }

  toRun(row: CronRunRow): CronJobRun {
    return {
      id: row.id,
      jobId: row.job_id,
      jobName: row.job_name,
      agent: row.agent,
      status: row.status as CronRunStatus,
      trigger: row.trigger as CronJobRun['trigger'],
      scheduledFor: row.scheduled_for,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      sessionId: row.session_id,
      agentSessionId: row.agent_session_id,
      cwd: row.cwd,
      error: row.error,
    };
  }

  /** Job summaries grouped by directory, for the home screen's project tree. */
  summariesByCwd(): Map<string, CronJobSummary[]> {
    const out = new Map<string, CronJobSummary[]>();
    for (const row of readCronJobs(this.db)) {
      const list = out.get(row.cwd) ?? [];
      list.push({
        id: row.id,
        name: row.name,
        enabled: row.enabled === 1,
        cronExpr: row.cron_expr,
        timeZone: row.time_zone,
        nextRunAt: row.next_run_at,
        lastRunStatus: (row.last_run_status as CronRunStatus | null) ?? null,
        skipPermissionsEnabled: row.skip_permissions === 1,
      });
      out.set(row.cwd, list);
    }
    return out;
  }
}

function parsePreset(json: string | null): CronSchedulePreset | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as CronSchedulePreset;
  } catch {
    return null;
  }
}

/**
 * PA-106: Mint a human-readable session title with timestamp suffix in the job's timezone,
 * e.g. "Nightly Sync (2026-09-26 00:00)".
 */
export function formatCronRunTitle(name: string, timeZone: string, timestamp: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(timestamp));
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
    return clampTitle(`${name} (${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')})`);
  } catch {
    const d = new Date(timestamp);
    return clampTitle(`${name} (${d.toISOString().slice(0, 16).replace('T', ' ')})`);
  }
}

export { serverTimeZone };
