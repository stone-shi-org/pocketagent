import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentBinaryCopy,
  AgentInstallEvent,
  AgentSetupState,
  InstallAgentAction,
  InstallableAgent,
  InstallableAgentId,
} from '@pocketagent/protocol';
import { INSTALLABLE_AGENT_IDS } from '@pocketagent/protocol';
import { OutputBuffer } from '../terminal/output-buffer.js';
import { buildChildEnv } from '../sessions/env.js';
import { usageProbeCwd } from '../usage/probe-cwd.js';
import { recordAgentAuthProbe, recordAgentInstall, readAgentDefaults, type Db } from '../db/index.js';
import {
  catalogEntry,
  catalogPlatformProblem,
  installableAgents,
  isOfficialInstallPath,
  npmInstallCommand,
  npmUninstallCommand,
  type CatalogEntry,
} from './catalog.js';
import {
  agentBinSearchDirs,
  buildExecutableSpawnSpec,
  darwinSystemBinDirs,
  executableSearchDirs,
  findExecutableCandidates,
  installPrefixBinDirs,
  normalizeDir,
  resolveExecutable,
  type ExecutableLookupOptions,
  type PathModule,
} from './registry.js';
import type { AgentRegistry } from './registry.js';
import { deriveSetupState, probeAgentAuth } from './auth-probe.js';
import { probeAndRecordAgentVersion } from './version-probe.js';
import type { HolderService } from '../holder/index.js';
import { killProcessTree, type ProcessTreeLogger } from '../process-tree.js';

/**
 * An install is slow — a 200 MB download over a domestic connection — and a
 * timeout here is legitimate where a timeout on an *approval* never is. The
 * distinction is not stylistic: an unanswered approval is a decision a human
 * has not made yet, and deciding it for them is the thing the standing
 * no-decay rule forbids. A wedged installer is nobody's decision; it is a
 * process holding the single install slot forever. Every other subprocess here
 * is bounded the same way (probes at 15s, `exec_command` at 60s).
 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** ~256 KB of installer chatter is far more than anyone reads and bounds one job's memory. */
const LOG_BUFFER_BYTES = 256 * 1024;

/**
 * The largest installer script accepted. The biggest one today (pi's) is
 * ~60 KB; a response far past that is not an installer script.
 */
const MAX_SCRIPT_BYTES = 1024 * 1024;
const SCRIPT_FETCH_TIMEOUT_MS = 60_000;

/**
 * Removed from an installer's environment. The container image sets
 * `NPM_CONFIG_PREFIX=$HOME/.npm-global`, and npm reads env config
 * case-insensitively — so anything an official installer or update command
 * does with `npm -g` (pi's legacy mode, `pi update` on a legacy install) would
 * otherwise land in exactly the prefix PA-104 moves installs *out* of.
 */
const UNSET_FOR_OFFICIAL = ['NPM_CONFIG_PREFIX', 'npm_config_prefix'] as const;

type InstallState = 'running' | 'succeeded' | 'failed';

/**
 * What one job will run, decided synchronously in `start` so the stream's
 * first frame can say exactly what the operator is watching.
 */
type InstallPlan =
  | {
      kind: 'script';
      scriptUrl: string;
      interpreter: 'bash' | 'sh' | 'pwsh';
      args: string[];
      env: Record<string, string>;
      source: string;
    }
  | {
      kind: 'exec';
      command: string;
      args: string[];
      env: Record<string, string>;
      unsetEnv: string[];
      source: string;
      /** For a removal: the prefix whose copy is being uninstalled. */
      removePrefix?: string;
    };

interface InstallJob {
  id: InstallableAgentId;
  action: InstallAgentAction;
  plan: InstallPlan;
  state: InstallState;
  startedAt: number;
  log: OutputBuffer;
  error: string | null;
  /** Live stream attachments. A job with none still runs to completion. */
  listeners: Set<(event: AgentInstallEvent) => void>;
  done: Promise<void>;
}

export interface RunOutcome {
  code: number | null;
  timedOut: boolean;
  startError: string | null;
}

/** Injected in tests so no test ever runs a real installer. */
export interface InstallRunner {
  (spec: {
    command: string;
    args: string[];
    env: Record<string, string>;
    unsetEnv: string[];
    cwd: string;
    onOutput: (chunk: string) => void;
  }): Promise<RunOutcome>;
}

/**
 * Fetches an installer script. Injected in tests so no test ever touches the
 * network. Returns the URL the body finally came from, because a redirect is
 * followed and the scheme check applies to where the bytes came from, not to
 * where the request started.
 */
export type ScriptFetcher = (url: string) => Promise<{ body: Buffer; finalUrl: string }>;

export class AgentInstallError extends Error {
  constructor(
    message: string,
    readonly code: 'busy' | 'prefix_undetectable' | 'nothing_to_remove' | 'home_not_writable' | 'unsupported_platform',
    readonly status: number,
  ) {
    super(message);
    this.name = 'AgentInstallError';
  }
}

/**
 * Installs, updates and cleans up agent CLIs on demand (PA-68, PA-104).
 *
 * ## An install is a job; the stream is only a view of it
 *
 * An install lasts minutes, during which a phone will lock its screen, a
 * reverse proxy will hit its idle timeout, and the operator will reasonably
 * navigate away. If the stream owned the work, all three would either abort an
 * install halfway or leave it writing to a dead socket forever. So the job is
 * authoritative and the response is a subscriber: closing the stream detaches,
 * re-`POST`ing the same id attaches to the job already in flight, and the log
 * lives in the same sequence-numbered `OutputBuffer` a terminal session uses.
 * This is the "the drain is the pump, not the sensor" split
 * `RunExecutor.startPocketAgent` settled on.
 *
 * ## One at a time
 *
 * A second job for a *different* agent is refused (409) rather than queued:
 * these are large downloads, and `RunQueue` keys on working trees with
 * occupancy derived from live sessions, none of which an install has.
 *
 * ## Official location, or the job fails (PA-104)
 *
 * Every job for an official-script agent ends by resolving the binary through
 * the same `resolveExecutable` order sessions use and requiring that the copy
 * that runs is the official install (`isOfficialInstallPath`). PA-68 only
 * logged a warning when the copy that ran was not the one just installed; that
 * warning fired for pi on 2026-09-23 and nobody saw it, which is how an
 * "upgrade" came to change nothing. It is now the rule, and the error names
 * the copy that runs instead.
 */
export class AgentInstallService {
  private readonly jobs = new Map<InstallableAgentId, InstallJob>();

  constructor(
    private readonly deps: {
      db: Db;
      agents: AgentRegistry;
      /** Read per job, so a settings change applies without a restart. */
      installPrefix: () => string;
      npmBin?: string;
      runner?: InstallRunner;
      fetchScript?: ScriptFetcher;
      /** Override OS platform (defaults to `process.platform`; injectable for Linux tests). */
      platform?: NodeJS.Platform;
      /** Override executable lookup options (injectable for Linux tests of win32 layouts). */
      lookupOptions?: ExecutableLookupOptions;
      /** Override home writability preflight options (injectable for tests). */
      homeWritabilityOptions?: HomeWritabilityOptions;
      /** PA-293: Optional session holder so installs, updates (`claude update`), and probes run inside the runner. */
      holder?: HolderService;
      logger?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
    },
  ) {}

  private get useHolderRunner(): boolean {
    return this.deps.runner === undefined && this.deps.holder?.isAvailable() === true;
  }

  private findCandidates(bin: string) {
    if (this.deps.lookupOptions === undefined && this.deps.holder?.isAvailable()) {
      return this.deps.holder.resolveExecutableCandidates(bin);
    }
    return findExecutableCandidates(bin, this.lookupOpts);
  }

  private resolveBin(bin: string): string | null {
    return this.findCandidates(bin)[0]?.path ?? null;
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private get lookupOpts(): ExecutableLookupOptions | undefined {
    if (this.deps.lookupOptions !== undefined) {
      return { platform: this.platform, ...this.deps.lookupOptions };
    }
    return this.deps.platform !== undefined ? { platform: this.deps.platform } : undefined;
  }

  private get pathMod(): PathModule {
    return this.deps.lookupOptions?.pathModule ?? path;
  }

  catalog(): InstallableAgent[] {
    return installableAgents(this.platform);
  }

  /**
   * Whether an npm-method install into the configured prefix would be found.
   * Official-script installs never write there, so this gates only the npm
   * fallback.
   */
  prefixDetectable(): boolean {
    const p = this.pathMod;
    const binDir = normalizeDir(p.join(this.deps.installPrefix(), 'bin'), this.platform, p);
    const opts = this.lookupOpts;
    if (agentBinSearchDirs(opts).some((dir) => normalizeDir(dir, this.platform, p) === binDir)) return true;
    return executableSearchDirs(opts).some((dir) => normalizeDir(dir, this.platform, p) === binDir);
  }

  /** The live job for an id, if any — used by the route to decide attach vs start. */
  jobFor(id: InstallableAgentId): { state: InstallState; lastSeq: number } | null {
    const job = this.jobs.get(id);
    return job ? { state: job.state, lastSeq: job.log.getLastSeq() } : null;
  }

  /**
   * Start a job, or attach to one already running for the same id.
   *
   * Synchronous from the busy check to the claim (`this.jobs.set`) with no
   * `await` in between, for the same reason `RunQueue.tryAcquire` must be: an
   * `await` there hands one install slot to two requests.
   */
  start(
    id: InstallableAgentId,
    action: InstallAgentAction = 'install',
  ): { attached: boolean; subscribe: InstallSubscribe } {
    const existing = this.jobs.get(id);
    if (existing !== undefined && existing.state === 'running') {
      return { attached: true, subscribe: this.subscriber(existing, true) };
    }
    const busy = [...this.jobs.values()].find((j) => j.state === 'running');
    if (busy !== undefined) {
      throw new AgentInstallError(
        `An install of ${catalogEntry(busy.id, this.platform).displayName} is already running. Wait for it to finish, then try again.`,
        'busy',
        409,
      );
    }
    const entry = catalogEntry(id, this.platform);
    if (action !== 'remove-prefix-copy') {
      const platformProblem = catalogPlatformProblem(entry, this.platform);
      if (platformProblem !== null) {
        recordAgentInstall(this.deps.db, id, { ok: false, error: platformProblem });
        this.deps.logger?.warn({ agent: id, action, error: platformProblem }, 'agent CLI job refused');
        throw new AgentInstallError(platformProblem, 'unsupported_platform', 409);
      }
    }
    if (entry.method === 'npm' && action !== 'remove-prefix-copy' && !this.prefixDetectable()) {
      throw new AgentInstallError(
        `The agent install prefix (${this.deps.installPrefix()}) is not a directory this server searches for agent binaries, so an install there would not be found. Change it in Settings.`,
        'prefix_undetectable',
        409,
      );
    }
    if (entry.method === 'official-script' && action !== 'remove-prefix-copy') {
      const writabilityOpts: HomeWritabilityOptions | undefined =
        this.deps.homeWritabilityOptions !== undefined
          ? { platform: this.platform, ...this.deps.homeWritabilityOptions }
          : this.deps.platform !== undefined
            ? { platform: this.deps.platform }
            : undefined;
      const problem = homeWritabilityProblem(entry.homeDirs, writabilityOpts);
      if (problem !== null) {
        // Persisted as well as answered, so the Settings row still says why
        // after the dialog is closed — this is not a transient condition.
        recordAgentInstall(this.deps.db, id, { ok: false, error: problem });
        this.deps.logger?.warn({ agent: id, action, error: problem }, 'agent CLI job refused');
        throw new AgentInstallError(problem, 'home_not_writable', 409);
      }
    }
    const plan = this.planFor(id, entry, action);

    const job: InstallJob = {
      id,
      action,
      plan,
      state: 'running',
      startedAt: Date.now(),
      log: new OutputBuffer(LOG_BUFFER_BYTES),
      error: null,
      listeners: new Set(),
      done: Promise.resolve(),
    };
    this.jobs.set(id, job);
    job.done = this.run(job, entry);
    return { attached: false, subscribe: this.subscriber(job, false) };
  }

  /**
   * Decide what a job runs. Every argv here comes from the frozen catalog or
   * from a path this server resolved itself — never from the request, which
   * carried only an id and an action.
   */
  private planFor(id: InstallableAgentId, entry: CatalogEntry, action: InstallAgentAction): InstallPlan {
    const opts = this.lookupOpts;
    const p = this.pathMod;
    const npmCommand = this.deps.npmBin ?? this.resolveBin('npm') ?? 'npm';

    if (action === 'remove-prefix-copy') {
      const copy = prefixCopyOf(entry.binName, opts, this.deps.lookupOptions === undefined ? this.deps.holder : undefined);
      if (copy === null || entry.legacyNpmPackage === null) {
        throw new AgentInstallError(
          `There is no ${entry.displayName} copy in an install prefix (${installPrefixBinDirs(opts).join(', ')}) to remove.`,
          'nothing_to_remove',
          409,
        );
      }
      const prefix = p.dirname(p.dirname(copy.path));
      const { args, env } = npmUninstallCommand(entry.legacyNpmPackage, prefix);
      return {
        kind: 'exec',
        command: npmCommand,
        args,
        env,
        unsetEnv: [],
        source: `npm uninstall ${entry.legacyNpmPackage} (${prefix})`,
        removePrefix: prefix,
      };
    }

    if (entry.method === 'unavailable') {
      throw new AgentInstallError(entry.reason, 'unsupported_platform', 409);
    }

    if (entry.method === 'npm') {
      const { args, env } = npmInstallCommand(entry, this.deps.installPrefix(), action === 'update' ? 'latest' : 'pinned');
      return {
        kind: 'exec',
        command: npmCommand,
        args,
        env,
        unsetEnv: [],
        source: `${entry.packageName}@${action === 'update' ? 'latest' : entry.version}`,
      };
    }

    const runnerEnvPath =
      this.deps.lookupOptions === undefined && this.deps.holder?.isAvailable()
        ? (this.deps.holder.getRunnerEnv().path ?? undefined)
        : undefined;
    const officialEnv = {
      ...entry.env,
      PATH: officialInstallerPath(
        this.platform,
        runnerEnvPath !== undefined ? { ...opts, envPath: runnerEnvPath } : opts,
      ),
    };
    if (action === 'update' && entry.update.kind === 'binary') {
      // The copy that runs, and only if it is the official one: updating a
      // stray copy in place would "succeed" and leave the official install —
      // the one a human's shell runs — exactly as stale as before. With no
      // official copy yet, an update is a fresh official install.
      const running = this.findCandidates(entry.binName)[0];
      if (running !== undefined && isOfficialInstallPath(id, running.realPath, this.platform)) {
        return {
          kind: 'exec',
          command: running.path,
          args: [...entry.update.args],
          env: officialEnv,
          unsetEnv: [...UNSET_FOR_OFFICIAL],
          source: `${running.path} ${entry.update.args.join(' ')}`,
        };
      }
    }
    return {
      kind: 'script',
      scriptUrl: entry.scriptUrl,
      interpreter: entry.interpreter,
      args: [...entry.installArgs],
      env: officialEnv,
      source: entry.scriptUrl,
    };
  }

  private async run(job: InstallJob, entry: CatalogEntry): Promise<void> {
    // Never a workspace directory, and never the server's own cwd — see
    // `npmInstallCommand`'s doc comment for the corepack failure that makes
    // this load-bearing rather than merely tidy.
    const cwd = usageProbeCwd();

    const emitLog = (chunk: string): void => {
      const seq = job.log.append(chunk);
      this.emit(job, {
        kind: 'install_log',
        seq,
        text: chunk,
        truncated: job.log.getFirstSeq() > 1,
      });
    };

    const useHolder = this.useHolderRunner;
    const runner =
      this.deps.runner ??
      (useHolder && this.deps.holder
        ? createHolderInstallRunner(this.deps.holder, job.id)
        : createDefaultRunner(this.deps.logger));
    let scriptDir: string | null = null;
    try {
      let command: string;
      let args: string[];
      let env: Record<string, string>;
      let unsetEnv: string[];
      if (job.plan.kind === 'script') {
        const fetched = await this.fetchInstaller(job.plan.scriptUrl, job.plan.interpreter);
        const scriptFileName = job.plan.interpreter === 'pwsh' ? 'install.ps1' : 'install.sh';
        if ('error' in fetched) {
          job.error = fetched.error;
        } else {
          // PA-293: When running the installer through `pa-holder` (Docker two-container
          // split), `/tmp` is NOT shared between `server` and `runner`; stage the
          // downloaded script inside the shared holder socket directory instead.
          let stagingBase = os.tmpdir();
          if (useHolder && this.deps.holder?.socketPath) {
            const sharedTmp = path.join(path.dirname(this.deps.holder.socketPath), 'tmp');
            fs.mkdirSync(sharedTmp, { recursive: true, mode: 0o700 });
            stagingBase = sharedTmp;
          }
          scriptDir = fs.mkdtempSync(path.join(stagingBase, 'pocketagent-installer-'));
          const file = path.join(scriptDir, scriptFileName);
          fs.writeFileSync(file, fetched.body, { mode: 0o600 });
          const sha256 = createHash('sha256').update(fetched.body).digest('hex');
          emitLog(`Downloaded ${fetched.finalUrl} (${fetched.body.length} bytes, sha256 ${sha256})\n`);
          this.deps.logger?.info(
            { agent: job.id, action: job.action, script: fetched.finalUrl, bytes: fetched.body.length, sha256 },
            'running official agent installer',
          );
        }
        if (scriptDir === null) {
          command = job.plan.interpreter;
          args = [];
        } else if (job.plan.interpreter === 'pwsh') {
          const inv = resolvePowerShellInstallerInvocation(
            path.join(scriptDir, scriptFileName),
            job.plan.args,
            this.lookupOpts,
          );
          command = inv.command;
          args = inv.args;
        } else {
          command = job.plan.interpreter;
          args = [path.join(scriptDir, scriptFileName), ...job.plan.args];
        }
        env = job.plan.env;
        unsetEnv = [...UNSET_FOR_OFFICIAL];
      } else {
        command = job.plan.command;
        args = job.plan.args;
        env = job.plan.env;
        unsetEnv = job.plan.unsetEnv;
        this.deps.logger?.info({ agent: job.id, action: job.action, source: job.plan.source }, 'running agent CLI job');
      }

      if (job.error === null) {
        let outcome: RunOutcome;
        try {
          outcome = await runner({ command, args, env, unsetEnv, cwd, onOutput: emitLog });
        } catch (err) {
          outcome = { code: null, timedOut: false, startError: (err as Error).message };
        }
        const what =
          command === (this.deps.npmBin ?? 'npm')
            ? 'npm'
            : job.plan.kind === 'script'
              ? `${command} (running the official installer)`
              : describeCommand(job);
        job.error = installFailure(outcome, what);
        if (job.error !== null && outcome.startError === null) {
          // The one-line summary alone ("exited with code 1") is useless once
          // the dialog is closed — test01's failure read exactly that, with
          // the real cause only in a log nobody could see any more. The
          // command's own last words are the diagnosis, so they are kept.
          const tail = outputTail(job.log.replayAfter(0).data);
          if (tail !== '') job.error = `${job.error} Last output: ${tail}`;
        }
        if (job.error === null) {
          if (this.deps.holder?.isAvailable()) {
            await this.deps.holder.refreshRunnerExecutables([
              entry.binName,
              'npm',
              ...this.deps.agents.allBins(),
            ]);
          }
          job.error = this.verify(job, entry, emitLog);
        }
      }
    } finally {
      if (scriptDir !== null) fs.rmSync(scriptDir, { recursive: true, force: true });
    }

    job.state = job.error === null ? 'succeeded' : 'failed';
    if (job.action !== 'remove-prefix-copy') {
      recordAgentInstall(this.deps.db, job.id, job.error === null ? { ok: true } : { ok: false, error: job.error });
    }

    // Probe the CLI immediately: "installed" is not "ready", and the operator
    // is right here, watching, at the one moment that distinction is most
    // useful. Best-effort — neither probe rejects.
    if (job.state === 'succeeded' && job.action !== 'remove-prefix-copy') {
      const adapter = this.deps.agents.get(job.id);
      if (adapter !== undefined) {
        const result = await probeAgentAuth(adapter, this.deps.holder);
        recordAgentAuthProbe(this.deps.db, job.id, result);
        await probeAndRecordAgentVersion(this.deps.db, adapter, undefined, this.deps.holder);
      }
    }

    if (job.error !== null) {
      this.deps.logger?.warn({ agent: job.id, action: job.action, error: job.error }, 'agent CLI job failed');
    }

    this.emit(job, {
      kind: 'install_finished',
      ok: job.state === 'succeeded',
      error: job.error,
      setupState: this.setupStateFor(job.id),
    });
    job.listeners.clear();
  }

  /**
   * Did the job leave the host in the state it claimed? Returns the error, or
   * null. See the class comment: for an official-script agent the copy that
   * runs *must* be the official install.
   */
  private verify(job: InstallJob, entry: CatalogEntry, log: (chunk: string) => void): string | null {
    const opts = this.lookupOpts;
    const p = this.pathMod;
    if (job.action === 'remove-prefix-copy') {
      const prefix = job.plan.kind === 'exec' ? job.plan.removePrefix : undefined;
      const prefixBin = prefix !== undefined ? normalizeDir(p.join(prefix, 'bin'), this.platform, p) : null;
      const left = this.findCandidates(entry.binName).find(
        (c) => prefixBin !== null && normalizeDir(p.dirname(c.path), this.platform, p) === prefixBin,
      );
      return left === undefined
        ? null
        : `npm uninstall finished, but ${left.path} is still there. Remove it by hand.`;
    }
    const candidates = this.findCandidates(entry.binName);
    const running = candidates[0];
    if (running === undefined) {
      return `${describeCommand(job)} finished, but "${entry.binName}" is not in any directory this server searches (${executableSearchDirs(opts).join(p.delimiter)}).`;
    }
    log(`${entry.binName} now resolves to ${running.path}${running.realPath !== running.path ? ` → ${running.realPath}` : ''}\n`);
    if (entry.method === 'npm') {
      const prefixBin = p.join(this.deps.installPrefix(), 'bin');
      if (normalizeDir(p.dirname(running.path), this.platform, p) !== normalizeDir(prefixBin, this.platform, p)) {
        return `${entry.packageName} installed into ${prefixBin}, but the copy that runs is ${running.path}. Remove that copy, or it will keep running instead.`;
      }
      return null;
    }
    if (!isOfficialInstallPath(job.id, running.realPath, this.platform)) {
      return (
        `${describeCommand(job)} finished, but the copy of ${entry.binName} that runs is ${running.path}` +
        `${running.realPath !== running.path ? ` (→ ${running.realPath})` : ''}, not the official install. ` +
        `A human's login shell and this server would run different binaries. Remove that copy (Settings lists every copy it found) and install again.`
      );
    }
    return null;
  }

  private async fetchInstaller(
    url: string,
    interpreter: 'bash' | 'sh' | 'pwsh',
  ): Promise<{ body: Buffer; finalUrl: string } | { error: string }> {
    if (!url.startsWith('https://')) return { error: `Refusing to fetch an installer over a non-HTTPS URL: ${url}` };
    let fetched: { body: Buffer; finalUrl: string };
    try {
      fetched = await (this.deps.fetchScript ?? defaultFetchScript)(url);
    } catch (err) {
      return { error: `Could not download the official installer from ${url}: ${(err as Error).message}` };
    }
    if (!fetched.finalUrl.startsWith('https://')) {
      return { error: `The installer at ${url} redirected to a non-HTTPS URL (${fetched.finalUrl}); refusing to run it.` };
    }
    if (fetched.body.length === 0 || fetched.body.length > MAX_SCRIPT_BYTES) {
      return { error: `The installer at ${url} is ${fetched.body.length} bytes, which is not a plausible installer script; refusing to run it.` };
    }
    if (interpreter === 'pwsh') {
      // PowerShell scripts rarely carry a `#!` line (`claude.ai/install.ps1`
      // starts with `param(`, `codex/install.ps1` with `[CmdletBinding()]`), so
      // instead guard against binary payloads and HTML/XML error pages (captive
      // portals, region blocks, 404 pages).
      if (fetched.body.subarray(0, 1024).includes(0)) {
        return { error: `The response from ${url} is not a PowerShell script (binary content); refusing to run it.` };
      }
      const head = fetched.body
        .subarray(0, 512)
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .trimStart()
        .toLowerCase();
      if (head.length === 0 || head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<?xml')) {
        return { error: `The response from ${url} is not a PowerShell script (looks like HTML/XML); refusing to run it.` };
      }
    } else if (!fetched.body.subarray(0, 2).equals(Buffer.from('#!'))) {
      // An HTML error page (a captive portal, a region block) would otherwise be
      // handed to bash, which fails with a baffling syntax error.
      return { error: `The response from ${url} is not a shell script (no #! line); refusing to run it.` };
    }
    return fetched;
  }

  private setupStateFor(id: InstallableAgentId): AgentSetupState {
    const adapter = this.deps.agents.get(id);
    const available = adapter?.isAvailable?.() ?? false;
    const cached = readAgentDefaults(this.deps.db, id);
    return deriveSetupState(available, {
      state: cached?.last_auth_state ?? null,
      detail: cached?.last_auth_detail ?? null,
    }).setupState;
  }

  private emit(job: InstallJob, event: AgentInstallEvent): void {
    for (const listener of job.listeners) {
      try {
        listener(event);
      } catch {
        // A dead socket must not stop the install or the other subscribers.
      }
    }
  }

  private subscriber(job: InstallJob, attached: boolean): InstallSubscribe {
    return (afterSeq, onEvent) => {
      const entry = catalogEntry(job.id, this.platform);
      onEvent({
        kind: 'install_started',
        id: job.id,
        packageName: job.plan.source,
        source: job.plan.source,
        action: job.action,
        version: entry.method === 'npm' ? entry.version : null,
        attached,
      });
      // Replay before subscribing, so nothing arriving between the two is lost
      // or duplicated — the ordering rule the terminal replay path follows.
      const replay = job.log.replayAfter(afterSeq);
      if (replay.data !== '') {
        onEvent({
          kind: 'install_log',
          seq: replay.toSeq,
          text: replay.data,
          truncated: replay.truncated,
        });
      }
      if (job.state !== 'running') {
        onEvent({
          kind: 'install_finished',
          ok: job.state === 'succeeded',
          error: job.error,
          setupState: this.setupStateFor(job.id),
        });
        return () => undefined;
      }
      job.listeners.add(onEvent);
      return () => job.listeners.delete(onEvent);
    };
  }

  /** Awaits every in-flight job. Tests only; production lets them finish. */
  async settle(): Promise<void> {
    await Promise.all([...this.jobs.values()].map((j) => j.done));
  }
}

/**
 * Subscribe to a job: replay everything after `afterSeq`, then stream. Returns
 * an unsubscribe the route calls when the client goes away.
 */
export type InstallSubscribe = (
  afterSeq: number,
  onEvent: (event: AgentInstallEvent) => void,
) => () => void;

function describeCommand(job: InstallJob): string {
  if (job.action === 'remove-prefix-copy') return 'npm uninstall';
  if (job.plan.kind === 'script') return 'The official installer';
  return job.plan.source;
}

/**
 * `PATH` for an official installer or update command: what a human's login
 * shell would have, as nearly as the server can say without running one.
 *
 * Three rules, each learned from running the real installers:
 *
 * - **The install-prefix directories are removed.** opencode's installer exits
 *   early when *any* `opencode` on PATH already has the requested version, and
 *   pi's managed mode refuses to proceed past a pi it does not manage — so a
 *   leftover `~/.npm-global/bin` copy on the installer's PATH makes it do
 *   nothing or fail.
 * - **`~/.local/bin` is added**, because a stock Debian/Ubuntu `~/.profile`
 *   puts it on every login PATH once it exists, and pi's managed mode links its
 *   launcher from the first of its candidate directories that is *on PATH* —
 *   without it pi lands in `~/.pi/agent/bin`, where no login shell looks.
 * - **The vendor-specific directories (`~/.opencode/bin`, `~/.pi/agent/bin`)
 *   are not added.** An installer decides whether to write its "add me to your
 *   PATH" line to the shell profile by checking whether its directory is
 *   already on PATH; listing it here made opencode's installer skip that step,
 *   and a human's shell then could not find the opencode the server runs.
 *   (They are still searched first by `resolveExecutable`; this is only the
 *   installer's view.)
 *
 * The server's own Node directory is appended because pi's installer needs
 * `node`/`npm` and a systemd unit's PATH often does not name the Node running
 * this process.
 */
/**
 * Build the argv for running a downloaded `.ps1` official installer on Windows
 * (PA-274): prefers `pwsh -NoProfile -File <temp>.ps1`, falling back to
 * `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <temp>.ps1` only
 * when `pwsh` is absent (Windows PowerShell 5.1 defaults to `Restricted` and
 * otherwise refuses `-File`). Never uses `-Command` and never interpolates
 * client-supplied input.
 */
export function resolvePowerShellInstallerInvocation(
  scriptFile: string,
  scriptArgs: readonly string[],
  lookupOpts?: ExecutableLookupOptions,
): { command: string; args: string[] } {
  const opts: ExecutableLookupOptions = { platform: 'win32', ...lookupOpts };
  const pwsh = resolveExecutable('pwsh.exe', opts);
  if (pwsh !== null) {
    return {
      command: pwsh,
      args: ['-NoProfile', '-File', scriptFile, ...scriptArgs],
    };
  }
  const powershell = resolveExecutable('powershell.exe', opts);
  return {
    command: powershell ?? 'powershell.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, ...scriptArgs],
  };
}

export function officialInstallerPath(
  platform: NodeJS.Platform = process.platform,
  opts?: ExecutableLookupOptions,
): string {
  const resolvedOpts: ExecutableLookupOptions = { ...opts, platform };
  const p = resolvedOpts.pathModule ?? path;
  const home = resolvedOpts.homeDir ?? os.homedir();
  const envPath = resolvedOpts.envPath !== undefined ? resolvedOpts.envPath : (process.env.PATH ?? '');
  const demoted = new Set(installPrefixBinDirs(resolvedOpts).map((d) => normalizeDir(d, platform, p)));
  const pathDirs = envPath
    .split(p.delimiter)
    .filter(Boolean)
    .filter((d) => !demoted.has(normalizeDir(d, platform, p)));
  const candidates = [
    p.join(home, '.local', 'bin'),
    ...darwinSystemBinDirs(pathDirs, platform, p),
    ...pathDirs,
    p.dirname(process.execPath),
  ].filter((d) => !demoted.has(normalizeDir(d, platform, p)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of candidates) {
    const key = normalizeDir(dir, platform, p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out.join(p.delimiter);
}

/** The npm-prefix copy of a binary, if the search order finds one. */
function prefixCopyOf(
  binName: string,
  opts?: ExecutableLookupOptions,
  holder?: HolderService,
): { path: string; realPath: string } | null {
  const platform = opts?.platform ?? process.platform;
  const p = opts?.pathModule ?? path;
  const prefixBins = new Set(installPrefixBinDirs(opts).map((d) => normalizeDir(d, platform, p)));
  const candidates =
    opts === undefined && holder?.isAvailable()
      ? holder.resolveExecutableCandidates(binName)
      : findExecutableCandidates(binName, opts);
  return candidates.find((c) => prefixBins.has(normalizeDir(p.dirname(c.path), platform, p))) ?? null;
}

/**
 * Which executable runs for an agent, whether it is the official install, and
 * every other copy found (PA-104). Pure filesystem reads — no subprocess — so
 * `GET /api/agents` can call it on every request, the same budget
 * `available` already spends.
 *
 * Only for agents in the install catalog. The agent list has never exposed a
 * command line (`sessions.test.ts` asserts the shell's path stays out of it),
 * and the path is worth disclosing only where there is an official location
 * to compare it with and an install an operator can act on.
 */
export function agentBinaryReport(
  agentId: string,
  bin: string | undefined,
  opts?: ExecutableLookupOptions,
  holder?: HolderService,
): { resolvedPath: string | null; officialInstall: boolean | null; otherCopies: AgentBinaryCopy[] } {
  const none = { resolvedPath: null, officialInstall: null, otherCopies: [] };
  if (bin === undefined || !(INSTALLABLE_AGENT_IDS as readonly string[]).includes(agentId)) return none;
  const installable = agentId as InstallableAgentId;
  const platform = opts?.platform ?? process.platform;
  const p = opts?.pathModule ?? path;
  const useHolder = opts === undefined && holder?.isAvailable() === true;
  const candidates = useHolder
    ? holder.resolveExecutableCandidates(bin)
    : findExecutableCandidates(bin, opts);
  const running = candidates[0];
  if (running === undefined) return none;
  const prefixBins = new Set(installPrefixBinDirs(opts).map((d) => normalizeDir(d, platform, p)));
  const imageHome = useHolder
    ? (holder.getRunnerEnv().agentImageHome ? p.resolve(holder.getRunnerEnv().agentImageHome!) : agentImageHome(p))
    : agentImageHome(p);
  const keyFor = (filePath: string) => (platform === 'win32' ? p.resolve(filePath).toLowerCase() : filePath);
  const seen = new Set([keyFor(running.realPath)]);
  const otherCopies: AgentBinaryCopy[] = [];
  for (const copy of candidates.slice(1)) {
    const key = keyFor(copy.realPath);
    if (seen.has(key)) continue;
    seen.add(key);
    const imagePrefix = imageHome !== null ? `${keyFor(imageHome)}${p.sep}` : null;
    otherCopies.push({
      path: copy.path,
      realPath: copy.realPath,
      kind: prefixBins.has(normalizeDir(p.dirname(copy.path), platform, p))
        ? 'install-prefix'
        : imagePrefix !== null && key.startsWith(imagePrefix)
          ? 'image'
          : 'other',
    });
  }
  return {
    resolvedPath: running.path,
    officialInstall: isOfficialInstallPath(installable, running.realPath, platform),
    otherCopies,
  };
}

/**
 * Where the container image keeps its baked-in agent installs, or null outside
 * the image. Read from raw `process.env` rather than `Config`, like
 * `POCKETAGENT_BUILD_VERSION`: it is the image's own identity (`ENV` in
 * `docker/Dockerfile`), not something an operator chooses.
 *
 * It exists so an image copy can be told apart from a stray one. After the
 * first "Update" in a container the running copy moves into the mounted
 * `$HOME` (the image layer is read-only, so it cannot be updated in place),
 * and the baked-in copy is simply superseded; reporting it as "another copy,
 * remove it on the host" — as the first cut did on test01 — was advice that
 * cannot be followed.
 */
function agentImageHome(p: PathModule = path): string | null {
  const raw = process.env.AGENT_IMAGE_HOME?.trim();
  return raw ? p.resolve(raw) : null;
}

/**
 * The last few non-empty lines of a job's output, ANSI-stripped and capped —
 * enough to name the cause, short enough to live in one settings row.
 */
export function outputTail(output: string, maxLines = 3, maxChars = 400): string {
  const lines = output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const tail = lines.slice(-maxLines).join(' / ');
  return tail.length > maxChars ? `…${tail.slice(-maxChars)}` : tail;
}

export interface HomeWritabilityFs {
  existsSync(p: string): boolean;
  accessSync(p: string, mode?: number): void;
  statSync(p: string): { uid: number };
  openSync?: (p: string, flags: number) => number;
  closeSync?: (fd: number) => void;
  unlinkSync?: (p: string) => void;
}

export interface HomeWritabilityOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  pathModule?: Pick<PathModule, 'join' | 'dirname' | 'sep' | 'resolve'>;
  fsModule?: HomeWritabilityFs;
  /** Override Windows username in `icacls` hint (defaults to `os.userInfo().username`). */
  username?: string;
}

function safeCurrentUsername(): string | null {
  try {
    const name = os.userInfo().username?.trim();
    return name || null;
  } catch {
    return null;
  }
}

function isParentDirOf(parent: string, child: string, platform: NodeJS.Platform, sep: string): boolean {
  const a = platform === 'win32' ? parent.toLowerCase() : parent;
  const b = platform === 'win32' ? child.toLowerCase() : child;
  if (a === b) return false;
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  return b.startsWith(prefix);
}

/**
 * Whether the directories an official installer writes under `$HOME` are
 * writable by this process, and if not, the sentence that says how to fix it
 * (PA-104, Windows `icacls` path in PA-274). Null when everything is writable.
 *
 * Checked *before* running anything because the installer's own failure is
 * opaque and, worse, partial: on test01 `claude update` downloaded 2.1.283 and
 * then exited 1 unable to create `~/.local/bin`, because the image had shipped
 * root-owned `~/.local`, `~/.config`, `~/.codex` and `~/.cache` into
 * `/home/pocketagent` and Docker copied them into the empty home volume. The
 * container entrypoint deliberately never chowns a mounted volume, so the fix
 * has to be named rather than applied — and a root `docker exec` without
 * `--user` leaves exactly the same state, so this is not only that one bug.
 *
 * A path that does not exist yet is judged by its nearest existing parent,
 * which is what the installer will actually have to write into.
 */
export function homeWritabilityProblem(
  relDirs: readonly string[],
  opts?: HomeWritabilityOptions,
): string | null {
  const platform = opts?.platform ?? process.platform;
  const p = opts?.pathModule ?? (platform === 'win32' ? path.win32 : path);
  const fsMod: HomeWritabilityFs = opts?.fsModule ?? fs;
  const home = opts?.homeDir ?? os.homedir();
  const blocked = new Map<string, number | null>();
  for (const rel of ['', ...relDirs]) {
    let dir = rel === '' ? home : p.join(home, rel);
    while (!fsMod.existsSync(dir) && dir !== p.dirname(dir)) dir = p.dirname(dir);
    let writable = true;
    try {
      fsMod.accessSync(dir, fs.constants.W_OK);
      // On Windows, `accessSync(W_OK)` only checks the legacy DOS read-only
      // attribute and ignores NTFS directory ACLs. Probe actual file creation
      // when real fs primitives are available.
      if (platform === 'win32' && fsMod.openSync && fsMod.closeSync && fsMod.unlinkSync) {
        const probe = p.join(dir, `.pocketagent-write-test-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
        let fd: number | null = null;
        try {
          fd = fsMod.openSync(probe, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
        } finally {
          if (fd !== null) {
            try {
              fsMod.closeSync(fd);
            } catch {
              // Ignore close error on cleanup
            }
            try {
              fsMod.unlinkSync(probe);
            } catch {
              // Best-effort probe cleanup
            }
          }
        }
      }
    } catch {
      writable = false;
    }
    if (!writable) {
      let owner: number | null = null;
      if (platform !== 'win32') {
        try {
          owner = fsMod.statSync(dir).uid;
        } catch {
          // Unreadable too; the owner is simply unknown.
        }
      }
      blocked.set(dir, owner);
    }
  }
  if (blocked.size === 0) return null;
  // Report only the outermost offenders: fixing `~/.local` covers
  // `~/.local/share` beneath it.
  const allBlocked = [...blocked.keys()];
  const roots = allBlocked.filter(
    (d) => !allBlocked.some((o) => isParentDirOf(o, d, platform, p.sep)),
  );
  if (platform === 'win32') {
    const user = opts?.username ?? safeCurrentUsername() ?? '%USERNAME%';
    const commands = roots.map((d) => `icacls "${d}" /grant "${user}:(OI)(CI)F" /T`).join(' && ');
    return (
      `The installer cannot write its official location: ${roots.join(', ')} is not writable by ${user}. ` +
      `Fix the directory permissions from an elevated PowerShell or Command Prompt: \`${commands}\`. ` +
      `Nothing was installed.`
    );
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const who = uid !== null ? `uid ${uid}` : 'this server’s user';
  const owners = roots.map((d) => {
    const o = blocked.get(d);
    return `${d}${o === null || o === undefined ? '' : ` (owned by uid ${o}${o === 0 ? ', root' : ''})`}`;
  });
  const ids = uid !== null && gid !== null ? `${uid}:${gid}` : '<uid>:<gid>';
  return (
    `The installer cannot write its official location: ${owners.join(', ')} is not writable by ${who}. ` +
    `This is usually left by a \`docker exec\` without \`--user\` (it runs as root), or by a pocketagent-server ` +
    `image from before PA-104's fix. Fix the ownership, as root: \`chown -R ${ids} ${roots.join(' ')}\` — in a ` +
    `container, run it through \`docker exec -u 0 <container> …\`. Nothing was installed.`
  );
}

/**
 * Turn a runner outcome into the *real* error, or null on success.
 *
 * Deliberately specific rather than "install failed": the three ways this goes
 * wrong — the command missing entirely, the command refusing, and a run that
 * went on too long — are different problems with different fixes. The
 * command's own output is already in the log; this is the one-line summary
 * that gets persisted.
 */
export function installFailure(outcome: RunOutcome, what: string): string | null {
  if (outcome.startError !== null) {
    return what === 'npm'
      ? `Could not run npm: ${outcome.startError}. Node's npm must be on the server's PATH for this.`
      : `Could not run ${what}: ${outcome.startError}.`;
  }
  if (outcome.timedOut) {
    return `${what} took longer than ${Math.round(INSTALL_TIMEOUT_MS / 60000)} minutes and was stopped.`;
  }
  if (outcome.code !== 0) {
    return `${what === 'npm' ? 'npm' : what} exited with code ${outcome.code ?? 'unknown'}. See the log above for its own error.`;
  }
  return null;
}

/**
 * The real runner: argv, never through a shell.
 *
 * `detached: true` puts the child in its own session, which takes away its
 * controlling terminal. That is load-bearing: codex's and pi's installers
 * prompt on `/dev/tty` when they can open it, and a server started from a
 * terminal would otherwise hand them one — the prompt would wait, unseen,
 * until the 10-minute timeout. With no terminal both proceed non-interactively
 * by their own documented rules. It also makes the whole process group
 * killable on timeout, since an installer's children (curl, npm, tar) are what
 * actually hang.
 *
 * stdout and stderr are merged on purpose — progress goes to one and results to
 * the other, and an operator wants them interleaved in the order they happened.
 */
/**
 * PA-293: Runs agent installers and `claude update` inside `pa-holder` (`runner`)
 * so newly installed/updated binaries target the runner's environment and PATH.
 */
function createHolderInstallRunner(holder: HolderService, agentId: InstallableAgentId): InstallRunner {
  return async ({ command, args, env, unsetEnv, cwd, onOutput }) => {
    const childEnv = buildChildEnv({ cwd, overrides: env });
    for (const key of unsetEnv) delete childEnv[key];
    const res = await holder.runOneShot({
      argv: [command, ...args],
      cwd,
      env: childEnv,
      timeoutMs: INSTALL_TIMEOUT_MS,
      label: `pa:install:${agentId}`,
      captureCap: 1024,
      onOutput,
    });
    return {
      code: res.exitCode,
      timedOut: res.timedOut,
      startError: res.startError,
    };
  };
}

function createDefaultRunner(logger?: ProcessTreeLogger): InstallRunner {
  return ({ command, args, env, unsetEnv, cwd, onOutput }) =>
    new Promise((resolve) => {
      const childEnv = buildChildEnv({ cwd, overrides: env });
      for (const key of unsetEnv) delete childEnv[key];
      let child;
      try {
        const spec = buildExecutableSpawnSpec(command, args);
        child = spawn(spec.command, spec.args, {
          cwd,
          env: childEnv,
          detached: process.platform !== 'win32',
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ code: null, timedOut: false, startError: (err as Error).message });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProcessTree(child.pid, {
          signal: 'SIGKILL',
          fallbackKill: () => {
            child.kill('SIGKILL');
          },
          logger,
        });
        resolve({ code: null, timedOut: true, startError: null });
      }, INSTALL_TIMEOUT_MS);
      timer.unref?.();

    const onChunk = (chunk: Buffer): void => onOutput(chunk.toString('utf8'));
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, timedOut: false, startError: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut: false, startError: null });
    });
  });
}

const defaultFetchScript: ScriptFetcher = async (url) => {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(SCRIPT_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_SCRIPT_BYTES) throw new Error(`response is ${declared} bytes`);
  const body = Buffer.from(await res.arrayBuffer());
  return { body, finalUrl: res.url || url };
};
