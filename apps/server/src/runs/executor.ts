import crypto from 'node:crypto';
import type { SessionManager, StructuredLikeSession } from '../sessions/manager.js';
import { SessionError } from '../sessions/manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import { WorkspaceError } from '../workspaces/index.js';
import type { WorktreeService } from '../git/worktree.js';
import { WorktreeError } from '../git/worktree.js';
import type { PlannerChatService } from '../planner/chats.js';
import { PlannerChatError } from '../planner/chats.js';
import { isAutoApprovingAgentMode, type AgentEvent } from '@pocketagent/protocol';

/**
 * The worktree → session → prompt composite, shared by every trigger that
 * starts agent work with no human present.
 *
 * Extracted from `CronService`, which was its only caller until inbound
 * webhooks arrived. The two triggers differ entirely in *when* they fire and
 * in what they record — a schedule solves a clock, a webhook verifies a
 * signature — but the act of starting the run is identical, and it is the part
 * with the subtle ordering (watch before prompt) and the exact failure strings
 * that a second copy would get subtly wrong.
 *
 * What stays with the caller is bookkeeping: the executor never touches a
 * table. It reports progress through a `RunSink`, so one implementation writes
 * `cron_runs` and another writes `webhook_deliveries` without this file
 * knowing either exists.
 */

/** What to run. `cwd` is the *saved* path; the executor re-resolves it. */
export interface RunSpec {
  cwd: string;
  agent: string;
  title: string;
  prompt: string;
  skipPermissions: boolean;
  model?: string | null;
  /**
   * Omit the key entirely for "use the agent's cached default"; present-and-null
   * means "the model's own default". The same tri-state `CreateSessionInput`
   * uses, and the reason this is `?:` rather than `| undefined`.
   */
  effort?: string | null;
  /**
   * PA-184: optional initial operating mode for agents that advertise modes
   * (e.g. `agy acp`'s `default`, `plan`, `accept-edits`, `auto`). Any
   * auto-approving mode is refused unless `skipPermissions` is true.
   */
  mode?: string | null;
  worktree:
    | { mode: 'none' }
    | { mode: 'current-branch' }
    /**
     * `branchName` is minted per call by the caller, never stored on a spec: a
     * repeating trigger with a *fixed* branch name succeeds exactly once and
     * then throws `branch_exists` forever. `mintBranchName` is here for that.
     */
    | { mode: 'new-branch'; branchName: string };
  /**
   * Continue an existing agent conversation instead of starting a fresh one.
   *
   * `forkSession` is pinned to `false` below rather than left to the default
   * (which is itself `false` — see `CreateSessionInput.forkSession`). Being
   * explicit here means an unattended run always appends in place even if
   * that default ever changes, rather than silently starting to branch a
   * duplicate chat per run.
   */
  resume?: { agentSessionId: string };
  /**
   * Run in this already-resolved directory instead of making a worktree.
   *
   * Used by a webhook's `per-issue` mode, where the worktree belongs to the
   * issue and was created by the first delivery. Still re-resolved for
   * containment — a path that was inside a project folder last week is not
   * automatically inside one now.
   *
   * A reused directory that has since been *deleted* is not a failure when the
   * spec also asks for a worktree (PA-98): the worktree was only ever a
   * disposable checkout — a human removed it after merging, or cleaned up
   * `.worktrees/` — and the issue still deserves its run. The executor then
   * makes one exactly as a first delivery would, from `cwd` and `worktree`.
   * `resume` survives only if that lands on the same path, because a Claude
   * Code transcript is keyed by cwd and resuming it anywhere else finds
   * nothing; otherwise the run starts a fresh conversation.
   */
  reuseCwd?: string;
  /** Message recorded when the adapter hands back a terminal session. */
  notStructuredMessage?: string;
  /** PA-199: durable active-turn provenance stamped before prompting. */
  turnOrigin?: {
    origin: 'webhook' | 'cron';
    webhookDeliveryId?: string | null;
    cronRunId?: string | null;
  };
}

/**
 * Where a run's progress is recorded.
 *
 * `onSettled` is called exactly once per run, from whichever path finishes
 * first — the `settled` latch lives in the executor so no sink has to own one,
 * and so a `turn_complete` followed minutes later by an `exit` cannot flip a
 * succeeded run to failed.
 */
export interface RunSink {
  /** The directory the run actually used — a per-run worktree, when it made one. */
  onCwd(cwd: string): void;
  onSessionStarted(sessionId: string): void;
  /** Arrives asynchronously in the first event; links the run to a transcript on disk. */
  onAgentSessionId(agentSessionId: string): void;
  /**
   * PA-10: the Pocket Agent chat this run is happening in — the pocket
   * equivalent of `onSessionStarted`, and the only handle a pocket run has.
   *
   * Optional so `CronService`'s sink, which cannot start a pocket run today,
   * needs no change at all. `startPocketAgent` is the only caller.
   */
  onPlannerChat?(chatId: string): void;
  onSettled(status: 'succeeded' | 'failed', error: string | null): void;
}

export type RunOutcome =
  | { ok: true; sessionId: string; cwd: string; session: StructuredLikeSession }
  | { ok: false; error: string };

/**
 * PA-10: what to run when the trigger's agent is a *Pocket Agent* rather than
 * a coding agent.
 *
 * A separate spec rather than a variant of `RunSpec`, because almost nothing
 * carries over: a Pocket Agent chat has no worktree (its workspace is
 * app-owned scratch space that the planner's own tools write to directly), no
 * git branch, no `cwd` to validate against the project workspace list, no
 * effort level, and no session. What survives is the part the trigger actually
 * cares about — a directory-less place to put one prompt, and a sink to report
 * it through.
 */
export interface PocketRunSpec {
  /** The planner workspace ("agent") to run in. */
  plannerWorkspaceId: string;
  /** Becomes the chat's title, so the run is identifiable in the Pocket Agent list. */
  title: string;
  prompt: string;
  /**
   * The trigger's own skip-permissions decision, passed straight through to
   * `PlannerChat.skipToolApprovalsEnabled`.
   *
   * With it off, a mutating tool call parks the turn and the run stays
   * genuinely in progress until a human answers in the Pocket Agent UI —
   * never a timeout, never a decay into an allow. That is the same
   * "unattended run waits forever" behaviour a cron job with the toggle off
   * already has, and the reason the sink observes the chat rather than only
   * draining its own generator.
   */
  skipPermissions: boolean;
  /** The planner model id to use; absent/null leaves the chat's own default. */
  model?: string | null;
  /**
   * Continue this chat instead of creating one — a webhook's `per-issue` mode,
   * where the conversation belongs to the issue.
   *
   * A chat id that no longer resolves (deleted from the Pocket Agent UI, or
   * pruned) silently starts a fresh chat rather than failing the run: the
   * mapping row is a cache, exactly as it already is for a session.
   */
  resumeChatId?: string;
  /** PA-199: durable active-turn provenance forwarded to `sendMessage`. */
  turnOrigin?: {
    origin: 'webhook' | 'cron';
    webhookDeliveryId?: string | null;
    cronRunId?: string | null;
  };
}

export type PocketRunOutcome = { ok: true; chatId: string } | { ok: false; error: string };

export interface RunExecutorOptions {
  sessions: SessionManager;
  workspaces: WorkspaceRegistry;
  worktrees: WorktreeService;
  /**
   * PA-10: required only to start a *Pocket Agent* run (`startPocketAgent`).
   *
   * Optional because `CronService` constructs an executor before this feature
   * reached it, and a cron job still cannot name a Pocket Agent — absent, a
   * pocket run fails with a clear message rather than crashing, which is the
   * same posture every other missing precondition in this file takes.
   */
  plannerChats?: PlannerChatService;
  logger?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  /** Prefixes the "run failed unexpectedly" log line, so the two callers are distinguishable. */
  label?: string;
  /** Injectable for tests, matching `CronService`. */
  now?: () => number;
}

export class RunExecutor {
  /**
   * Runs whose completion listeners are still attached, so `abandonAll()` can
   * close them out. Keyed by an opaque caller-chosen id, holding the sink so
   * shutdown does not need the caller to remember anything.
   */
  private readonly inFlight = new Map<string, RunSink>();
  /**
   * PA-10: teardown for a pocket run's chat observer, keyed the same way as
   * `inFlight`, so settling a run — including from `abandonAll` — always
   * detaches its listener instead of leaking one per delivery.
   */
  private readonly pocketDisposers = new Map<string, () => void>();
  /** PA-199: teardown for a coding session's event/exit watchers (`detachAll`). */
  private readonly sessionDisposers = new Map<string, () => void>();

  constructor(private readonly opts: RunExecutorOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Resolve cwd → optional worktree → structured session → watch → prompt.
   *
   * Never throws. Every failure is reported through both the return value and
   * `sink.onSettled('failed', …)`, because a background run has nobody to show
   * an exception to — the run list is the only place a failure can surface, and
   * a row left open in `starting` with no session cannot be reconciled later
   * (there is no session to ask about) and would block a `skip`-policy trigger
   * forever, with no timeout anywhere to rescue it.
   *
   * `runId` is the caller's own id for this run; it is used only as the
   * in-flight key and in log lines.
   */
  async start(runId: string, spec: RunSpec, sink: RunSink): Promise<RunOutcome> {
    try {
      return await this.run(runId, spec, sink);
    } catch (err) {
      // The specific failure modes are handled inside with their own messages;
      // this catches the ones nobody thought of. The raw message is preserved
      // deliberately — a generic replacement here is how an unexplained
      // `failed` row becomes unexplainable.
      this.opts.logger?.warn(
        { label: this.opts.label, runId, err },
        `${this.opts.label ?? 'run'} failed unexpectedly`,
      );
      const message = err instanceof Error ? err.message : String(err);
      this.settleNow(runId, sink, 'failed', message);
      return { ok: false, error: message };
    }
  }

  private async run(runId: string, spec: RunSpec, sink: RunSink): Promise<RunOutcome> {
    const fail = (message: string): RunOutcome => {
      this.settleNow(runId, sink, 'failed', message);
      return { ok: false, error: message };
    };

    // 1. Re-validate the directory. A folder can be removed from the workspace
    //    list, unmounted, or deleted long after the trigger was saved, and an
    //    unattended run is the last place to weaken containment.
    //    PA-98: a reused worktree that has been deleted is recreated rather
    //    than failed — see `RunSpec.reuseCwd`. Only `not_found` qualifies: a
    //    path that now resolves *outside* every project folder, or to a file,
    //    is a containment answer, and those still fail below. The fallback goes
    //    through the same resolve, against the project folder, so nothing
    //    about containment is relaxed.
    let reuseCwd = spec.reuseCwd;
    let resume = spec.resume;
    let recreatedFrom: string | null = null;
    let projectCwd: string;
    try {
      try {
        projectCwd = await this.opts.workspaces.resolveWorkspacePath(reuseCwd ?? spec.cwd);
      } catch (err) {
        if (
          reuseCwd === undefined ||
          spec.worktree.mode === 'none' ||
          !(err instanceof WorkspaceError) ||
          err.code !== 'not_found'
        ) {
          throw err;
        }
        recreatedFrom = reuseCwd;
        reuseCwd = undefined;
        projectCwd = await this.opts.workspaces.resolveWorkspacePath(spec.cwd);
      }
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const reason =
          err.code === 'not_found'
            ? 'The project folder no longer exists.'
            : err.code === 'forbidden'
              ? 'The project folder is no longer inside an added project folder.'
              : err.code === 'not_a_directory'
                ? 'The project path is no longer a directory.'
                : err.message;
        return fail(reason);
      }
      throw err;
    }

    // 2. A per-run worktree, when asked for. Skipped entirely when the caller
    //    supplied `reuseCwd`: that directory already *is* a worktree, made by
    //    an earlier run that owns it.
    let cwd = projectCwd;
    if (reuseCwd === undefined && spec.worktree.mode !== 'none') {
      const worktree = spec.worktree;
      try {
        const created = await this.opts.worktrees.create({
          projectCwd,
          branchMode: worktree.mode === 'new-branch' ? 'new' : 'current',
          ...(worktree.mode === 'new-branch'
            ? { branchName: worktree.branchName, reuseExisting: true }
            : {}),
        });
        cwd = created.cwd;
      } catch (err) {
        if (err instanceof WorktreeError) return fail(`Could not create a worktree: ${err.message}`);
        throw err;
      }
    }
    if (recreatedFrom !== null) {
      const samePath = cwd === recreatedFrom;
      if (!samePath) resume = undefined;
      this.opts.logger?.info(
        {
          label: this.opts.label,
          runId,
          previousCwd: recreatedFrom,
          cwd,
          resumed: resume !== undefined,
        },
        samePath
          ? `${this.opts.label ?? 'run'} recreated its deleted worktree`
          : `${this.opts.label ?? 'run'} recreated its deleted worktree at a new path; starting a fresh conversation`,
      );
    }
    sink.onCwd(cwd);

    // PA-184: unattended triggers (cron, webhooks) may only select a mode that
    // auto-approves beyond `default` when their own `skipPermissions` decision
    // already covers it.
    if (spec.mode && isAutoApprovingAgentMode(spec.mode) && !spec.skipPermissions) {
      return fail(
        `Cannot start unattended run in auto-approving mode "${spec.mode}" unless skip-permissions is enabled.`,
      );
    }

    // 3. Start the session. `create()` surfaces a missing agent binary as
    //    `agent_unavailable` for us, so there is no separate preflight.
    let session: StructuredLikeSession;
    try {
      const created = await this.opts.sessions.create({
        agent: spec.agent,
        cwd,
        // Legal because `cols`/`rows` are `nonnegative()`, and honest: a
        // structured session has no character grid and reports 0 anyway.
        cols: 0,
        rows: 0,
        transport: 'structured',
        title: spec.title,
        skipPermissions: spec.skipPermissions,
        ...(spec.model !== undefined && spec.model !== null ? { model: spec.model } : {}),
        // Only pass the key at all when the caller set it — see `RunSpec.effort`.
        ...('effort' in spec ? { effort: spec.effort } : {}),
        ...(spec.mode ? { mode: spec.mode } : {}),
        ...(resume !== undefined
          ? { resumeAgentSessionId: resume.agentSessionId, forkSession: false }
          : {}),
      });
      if (created.transport !== 'structured') {
        return fail(
          spec.notStructuredMessage ??
            'This run needs a structured session, but a terminal one was created.',
        );
      }
      session = created as StructuredLikeSession;
    } catch (err) {
      if (err instanceof SessionError) return fail(err.message);
      throw err;
    }

    sink.onSessionStarted(session.id);

    // 4. Watch for completion *before* prompting, so a turn that finishes
    //    instantly cannot land before anyone is listening.
    this.watch(runId, session, sink);

    // PA-27: `pi` and `opencode` report their `agentSessionId` synchronously,
    // inline, inside their own awaited `start()` — so `session_started` has
    // already fired and is gone by the time `watch()`'s listener attaches
    // above, and a webhook's `per-issue` conversation (and its "started by a
    // webhook" badge, which is keyed off `agent_session_id`) never learns the
    // id. `claude`/`agy` discover it later, asynchronously, from a detached
    // loop `start()` kicks off and returns before — `watch()` is in time for
    // those, so this is a no-op for them (`agentSessionId` is still null
    // here). Reading the property directly catches the synchronous backends
    // without needing an event that already passed; it is also what already
    // makes a *resumed* session's id known immediately, on every backend,
    // since the constructor seeds it from `spec.resumeAgentSessionId`.
    if (session.agentSessionId !== null) sink.onAgentSessionId(session.agentSessionId);

    if (spec.turnOrigin) {
      this.opts.sessions.setPendingTurnContext?.(session.id, spec.turnOrigin);
    }

    // 5. Send the prompt. No wait, no poll, no timeout: every structured
    //    backend sets `running` synchronously inside its own awaited
    //    `start()`, so by the time `create()` resolves there is nothing left
    //    to wait for. `prompt()` returning false therefore means the session
    //    is already dead — an asynchronous start failure surfacing between
    //    those two lines — not that it is not ready yet.
    if (!session.prompt(spec.prompt)) {
      return fail('The session ended before its prompt could be sent.');
    }

    return { ok: true, sessionId: session.id, cwd, session };
  }

  /**
   * Send a follow-up prompt into a session this executor is already watching.
   *
   * Used by a webhook's `per-issue` mode when a second event arrives for an
   * issue whose conversation is still live (and NOT resuming — gated by
   * `WebhookService.resumingPerIssueTarget`, PA-199 Round 7 revised C1).
   * Machine prompts never enter the human `session_prompt_queue`: when not
   * resuming this preserves exact pre-PA-199 direct delivery (`directoryPolicy:
   * 'allow'` and `skip-queue` work identically to master).
   */
  followUp(
    runId: string,
    session: StructuredLikeSession,
    prompt: string,
    sink: RunSink,
    turnOrigin?: { origin: 'webhook' | 'cron'; webhookDeliveryId?: string | null; cronRunId?: string | null },
  ): boolean {
    sink.onSessionStarted(session.id);
    this.watch(runId, session, sink);
    if (turnOrigin) {
      // `setPendingTurnContext` ignores already-busy sessions (R7-4).
      this.opts.sessions.setPendingTurnContext?.(session.id, turnOrigin);
    }
    if (!session.prompt(prompt)) {
      this.settleNow(runId, sink, 'failed', 'The session ended before its prompt could be sent.');
      return false;
    }
    return true;
  }

  /**
   * PA-199: re-attach a coding session completion watcher after boot
   * re-activation created a continuation session for an interrupted run.
   */
  attachSessionWatcher(runId: string, session: StructuredLikeSession, sink: RunSink): void {
    this.watch(runId, session, sink);
  }

  /**
   * PA-199: re-attach a Pocket Agent observer after boot re-activation resumed
   * an interrupted webhook/cron Pocket Agent turn.
   */
  attachPocketWatcher(runId: string, chatId: string, sink: RunSink): void {
    const planner = this.opts.plannerChats;
    if (!planner) return;
    this.pocketDisposers.get(runId)?.();
    this.inFlight.set(runId, sink);
    let settled = false;
    const settle = (status: 'succeeded' | 'failed', error: string | null): void => {
      if (settled) return;
      if (!this.inFlight.has(runId)) return;
      settled = true;
      this.inFlight.delete(runId);
      this.pocketDisposers.get(runId)?.();
      this.pocketDisposers.delete(runId);
      sink.onSettled(status, error);
    };
    const unsubscribe = planner.observe(chatId, (event) => {
      if (event.kind === 'turn_complete') {
        settle(
          event.isError ? 'failed' : 'succeeded',
          event.isError ? 'The Pocket Agent reported an error.' : null,
        );
      }
      if (event.kind === 'permission_request') {
        this.opts.logger?.info(
          { label: this.opts.label, runId, chatId, toolName: event.toolName },
          'pocket agent run is waiting for a tool approval',
        );
      }
    });
    this.pocketDisposers.set(runId, unsubscribe);
  }

  /**
   * PA-10: the Pocket Agent equivalent of `start` — chat → watch → prompt.
   *
   * Deliberately its own method rather than a branch inside `run()`: the two
   * share the *contract* (never throws, exactly one `onSettled`, liveness asked
   * rather than timed) but none of the steps. There is no directory to
   * re-validate, no worktree to mint and no session to create; what there is
   * instead is a chat, and a turn that is driven by a generator nobody else is
   * holding.
   *
   * Two things here are subtler than they look.
   *
   * First, the ordering still matches `run()`'s "watch before prompt", and for
   * a sharper reason: `sendMessage` is a generator, so *nothing happens* until
   * its first `next()`. Subscribing before that call is therefore not merely
   * early enough — it is the only way to be sure no event is missed, since the
   * first `next()` can already produce `user_prompt` and, for a trivially short
   * turn, everything after it.
   *
   * Second, the run is settled by the *observer*, not by draining the
   * generator, because a turn that parks on an approval ends its generator
   * while genuinely still running. When a human eventually answers in the
   * Pocket Agent UI, the continuation is driven by `resolveApproval` streaming
   * to their browser; the observer is what lets this run's sink see the
   * `turn_complete` that comes out of it. Draining still happens — somebody has
   * to pull the generator or the turn never advances — but it is the pump, not
   * the sensor.
   */
  async startPocketAgent(
    runId: string,
    spec: PocketRunSpec,
    sink: RunSink,
  ): Promise<PocketRunOutcome> {
    const fail = (message: string): PocketRunOutcome => {
      this.settleNow(runId, sink, 'failed', message);
      return { ok: false, error: message };
    };

    const planner = this.opts.plannerChats;
    if (planner === undefined) {
      return fail('This trigger names a Pocket Agent, but Pocket Agents are not available here.');
    }

    const unattendedProblem =
      planner.checkUnattendedModel?.({
        workspaceId: spec.plannerWorkspaceId,
        modelId: spec.model ?? null,
        chatId: spec.resumeChatId ?? null,
        noun: 'triggered by a webhook',
      }) ?? null;
    if (unattendedProblem !== null) {
      return fail(unattendedProblem);
    }

    // 1. Resolve the chat. `resumeChatId` is a cache hint, so a stale one
    //    starts a fresh chat rather than failing the run.
    let chat = spec.resumeChatId !== undefined ? planner.get(spec.resumeChatId) : null;
    if (chat === null) {
      try {
        chat = planner.create({
          workspaceId: spec.plannerWorkspaceId,
          title: spec.title,
          ...(spec.model !== undefined && spec.model !== null ? { modelId: spec.model } : {}),
          skipToolApprovals: spec.skipPermissions,
        });
      } catch (err) {
        if (err instanceof PlannerChatError) {
          return fail(
            err.code === 'not_found'
              ? 'The Pocket Agent this trigger names no longer exists.'
              : err.message,
          );
        }
        throw err;
      }
    }
    const chatId = chat.id;
    sink.onPlannerChat?.(chatId);

    // 2. Watch, before the turn can produce anything. See the doc comment.
    this.inFlight.set(runId, sink);
    let settled = false;
    const settle = (status: 'succeeded' | 'failed', error: string | null): void => {
      if (settled) return;
      // Also guarded on still being in flight, not only on the local latch:
      // `abandonAll` settles this run's sink directly and clears the map, and
      // the background drain below can outlive that call by a microtask (it is
      // pumping a generator nobody is waiting on). Without this, a shutdown
      // during a pocket turn would report the delivery settled twice, breaking
      // `RunSink`'s documented "exactly once" contract.
      if (!this.inFlight.has(runId)) return;
      settled = true;
      this.inFlight.delete(runId);
      this.pocketDisposers.get(runId)?.();
      this.pocketDisposers.delete(runId);
      sink.onSettled(status, error);
    };

    const unsubscribe = planner.observe(chatId, (event) => {
      if (event.kind === 'turn_complete') {
        settle(
          event.isError ? 'failed' : 'succeeded',
          event.isError ? 'The Pocket Agent reported an error.' : null,
        );
      }
      if (event.kind === 'permission_request') {
        // Not a failure and not a settle: the run is parked, exactly as a
        // coding-agent run parked on an unanswered approval is. Logged because
        // "my webhook says running and nothing is happening" has exactly one
        // answer, and this line is it.
        this.opts.logger?.info(
          { label: this.opts.label, runId, chatId, toolName: event.toolName },
          'pocket agent run is waiting for a tool approval',
        );
      }
    });
    this.pocketDisposers.set(runId, unsubscribe);

    // 3. Prompt, and keep pumping. The first `next()` is awaited separately so
    //    a synchronous precondition failure (no LLM endpoint configured, no
    //    model chosen) still becomes a `failed` run with its own message rather
    //    than an unhandled rejection in the background drain below.
    const turn = planner.sendMessage(chatId, spec.prompt, {
      ...(spec.turnOrigin
        ? {
            origin: spec.turnOrigin.origin,
            webhookDeliveryId: spec.turnOrigin.webhookDeliveryId ?? null,
            cronRunId: spec.turnOrigin.cronRunId ?? null,
          }
        : {}),
    });
    try {
      const first = await turn.next();
      if (first.done === true) {
        // A turn that produced nothing at all. Nothing can settle it later, so
        // it has to be settled here or the row stays open forever.
        settle('failed', 'The Pocket Agent turn ended without producing anything.');
        return { ok: false, error: 'The Pocket Agent turn ended without producing anything.' };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      settle('failed', message);
      return { ok: false, error: message };
    }

    void (async () => {
      try {
        while (true) {
          const next = await turn.next();
          if (next.done === true) break;
        }
      } catch (err) {
        this.opts.logger?.warn(
          { label: this.opts.label, runId, chatId, err },
          'pocket agent run failed while streaming',
        );
        settle('failed', err instanceof Error ? err.message : String(err));
      }
    })();

    return { ok: true, chatId };
  }

  /**
   * Liveness for a pocket run, asked of this executor rather than of a session
   * — a pocket run has none.
   *
   * In-memory only, and that is the honest answer: after a restart nothing is
   * pumping that turn any more, and the caller's own boot-time "close out rows
   * a previous server left open" pass is what reconciles it. Same no-timeout
   * discipline as `isAlive`.
   */
  isPocketRunAlive(runId: string): boolean {
    return this.inFlight.has(runId);
  }

  /**
   * Attach completion listeners for one run.
   *
   * The first `turn_complete` ends the run. One run is one prompt and one turn
   * — if someone then keeps chatting in the session it created, the session
   * lives on but the *run* is finished. A run records what the trigger did, not
   * everything that ever happened downstream of it.
   */
  private watch(runId: string, session: StructuredLikeSession, sink: RunSink): void {
    this.sessionDisposers.get(runId)?.();
    this.inFlight.set(runId, sink);
    let settled = false;

    const cleanup = (): void => {
      session.off?.('event', onEvent);
      session.off?.('exit', onExit);
      this.sessionDisposers.delete(runId);
    };

    const settle = (status: 'succeeded' | 'failed', error: string | null): void => {
      if (settled) return;
      if (!this.inFlight.has(runId)) return;
      settled = true;
      cleanup();
      this.inFlight.delete(runId);
      sink.onSettled(status, error);
    };

    const onEvent = (_seq: number, event: AgentEvent): void => {
      if (event.kind === 'session_started' && event.agentSessionId) {
        sink.onAgentSessionId(event.agentSessionId);
      }
      if (event.kind === 'turn_complete') {
        if (this.opts.sessions.wasInterruptedByShutdown?.(session.id)) return;
        settle(
          event.isError ? 'failed' : 'succeeded',
          event.isError ? 'The agent reported an error.' : null,
        );
      }
    };

    const onExit = (): void => {
      if (this.opts.sessions.wasInterruptedByShutdown?.(session.id)) return;
      settle('failed', 'The session ended before its turn completed.');
    };

    session.on('event', onEvent);
    session.on('exit', onExit);
    this.sessionDisposers.set(runId, cleanup);
  }

  /**
   * Settle a run that never got as far as `watch`, so pre-session failures and
   * post-session ones take the same path out.
   */
  private settleNow(
    runId: string,
    sink: RunSink,
    status: 'succeeded' | 'failed',
    error: string | null,
  ): void {
    this.inFlight.delete(runId);
    this.sessionDisposers.get(runId)?.();
    this.sessionDisposers.delete(runId);
    sink.onSettled(status, error);
  }

  /**
   * Settle every in-flight run through its own sink.
   *
   * Called on shutdown when durable turns is off (real reason is known now);
   * the next boot's "mark stale rows failed" pass stays as the crash path only.
   */
  abandonAll(reason: string): void {
    for (const dispose of this.sessionDisposers.values()) dispose();
    this.sessionDisposers.clear();
    for (const [, sink] of this.inFlight) {
      sink.onSettled('failed', reason);
    }
    this.inFlight.clear();
    // PA-10: a pocket run's listener lives on `PlannerChatService`, which
    // outlives this executor's shutdown, so dropping `inFlight` alone would
    // leave it attached and firing into an already-settled sink.
    for (const dispose of this.pocketDisposers.values()) dispose();
    this.pocketDisposers.clear();
  }

  /**
   * PA-199 (R2-4): detach one run's watchers and drop it from `inFlight` so a
   * resumed run that fails during boot recovery releases its concurrency slot
   * instead of staying stranded in `isPocketRunAlive()`.
   */
  detachRun(runId: string): void {
    this.sessionDisposers.get(runId)?.();
    this.sessionDisposers.delete(runId);
    this.pocketDisposers.get(runId)?.();
    this.pocketDisposers.delete(runId);
    this.inFlight.delete(runId);
  }

  /**
   * PA-199: detach every in-flight watcher on graceful shutdown WITHOUT
   * settling runs as failed, so rows remain `running` in SQLite for boot
   * re-activation (matching PA-171's `remoteRuns.stopAll()`).
   */
  detachAll(): void {
    for (const dispose of this.sessionDisposers.values()) dispose();
    this.sessionDisposers.clear();
    for (const dispose of this.pocketDisposers.values()) dispose();
    this.pocketDisposers.clear();
    this.inFlight.clear();
  }

  /**
   * Liveness, asked of the session rather than inferred from a clock.
   *
   * A timeout would kill a legitimately long turn, and a run parked on an
   * unanswered approval is *genuinely still running* — force-failing it is the
   * same disrespect for an undecided decision that the no-timeout rule exists
   * to prevent.
   */
  isAlive(sessionId: string | null): boolean {
    if (sessionId === null) return false;
    const info = this.opts.sessions.find(sessionId);
    return info !== null && (info.status === 'starting' || info.status === 'running');
  }
}

/**
 * `nightly-review-20260828-0900-a3f9c1` — readable in `git branch`, and unique
 * per call.
 *
 * The stamp is derived from the firing instant in the trigger's own zone so the
 * branch reads correctly, and the hex suffix removes the "fire twice in one
 * minute" collision.
 */
export function mintBranchName(
  base: string,
  timeZone: string,
  instant: number,
  fallback = 'run',
): string {
  const slug =
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || fallback;
  return `${slug}-${stampIn(instant, timeZone)}-${crypto.randomBytes(3).toString('hex')}`;
}

/** `YYYYMMDD-HHmm` in the given zone, so the branch name reads correctly. */
export function stampIn(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(ms));
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
    return `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}`;
  } catch {
    return String(ms);
  }
}
