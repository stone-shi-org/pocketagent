import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { query, type SDKUserMessage, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo } from '@pocketagent/protocol';
import {
  sanitizeHolderEnv,
  type HolderService,
  type HolderSpawnedProcess,
} from '../holder/index.js';
import { normalizeAgyModelList, normalizeModels, normalizePiModels } from './normalize.js';

/**
 * Standalone, session-free model discovery for Settings' "Coding Agents"
 * "Refresh" button (PA-50). Every function here re-runs the exact discovery
 * call its own session class already makes on start
 * (`AgySession.fetchInitialModels`, `PiSession.fetchInitialModels`,
 * `StructuredSession.fetchInitialModels`) but with no `ManagedSession`, no
 * session row, and none of `SessionManager.create`'s `maxSessions`
 * accounting — the caller (`SessionManager.refreshAgentCatalog`) is asked to
 * do this deliberately, on demand, not at boot. `codex`/`opencode` have no
 * equivalent here: their discovery already goes through a *shared* daemon
 * process the manager already owns (`getOrCreateCodexServer`/
 * `getOrCreateOpencodeServer`), so refreshing them is just one more RPC/HTTP
 * call on that existing connection, done directly in `manager.ts`.
 */

/** Every probe here is a metadata call, not a conversation — this is generous headroom, not a tuned budget. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Re-run agy's own `agy models` discovery outside any session — the exact
 * subcommand `AgySession.fetchInitialModels` spawns per session, confirmed
 * live (v1.1.12+, re-confirmed against v1.2.2 while building this) to need
 * no cwd-specific state: it is a flat, global catalog, so the caller's `cwd`
 * only matters in the sense that `execFile`/`spawn` needs one — pass
 * `usageProbeCwd()`, never a workspace root, for the same reason
 * `usage/probe-cwd.ts` documents. Closing stdin immediately matters here for
 * the same reason it does in `AgySession.fetchInitialModels`: `agy models`
 * hangs forever against a still-open stdin pipe.
 */
export async function probeAgyModels(
  executable: string,
  cwd: string,
  env: Record<string, string>,
  holder?: HolderService,
): Promise<ModelInfo[]> {
  if (holder?.isAvailable()) {
    const res = await holder.runOneShot({
      argv: [executable, 'models'],
      cwd,
      env,
      timeoutMs: PROBE_TIMEOUT_MS,
      label: 'pa:probe:models:agy',
    });
    if (res.startError !== null) throw new Error(res.startError);
    if (res.timedOut) throw new Error('agy models timed out.');
    if (res.exitCode !== 0) throw new Error(`agy models exited with code ${res.exitCode}.`);
    return normalizeAgyModelList(res.stdout);
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, ['models'], { cwd, env });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    child.stdin.end();

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', () => {
      // Nothing here is worth surfacing — see `AgySession.fetchInitialModels`.
    });

    let settled = false;
    const killer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      reject(new Error('agy models timed out.'));
    }, PROBE_TIMEOUT_MS);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (code !== 0) {
        reject(new Error(`agy models exited with code ${code}.`));
        return;
      }
      resolve(normalizeAgyModelList(stdout));
    });
  });
}

/**
 * Ask pi's `get_available_models` RPC outside any session, via a throwaway
 * `pi --mode rpc` process spun up, asked exactly one question, and killed —
 * the same RPC `PiSession.fetchInitialModels` sends to a session's own
 * long-lived process (docs/rpc.md, confirmed live v0.84.1), reused standalone
 * here. `--session-id` gets a fresh random id rather than any real
 * `agentSessionId`: this process never receives a `prompt` command, so
 * nothing about it is conversational and there is nothing for a later resume
 * to find.
 */
export async function probePiModels(
  executable: string,
  cwd: string,
  env: Record<string, string>,
  holder?: HolderService,
): Promise<ModelInfo[]> {
  if (holder?.isAvailable()) {
    const proc = await holder.spawnProcess({
      argv: [executable, '--mode', 'rpc', '--session-id', crypto.randomUUID()],
      cwd,
      env: sanitizeHolderEnv(env),
      mode: 'pipe',
      label: 'pa:probe:models:pi',
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);
        proc.kill('SIGKILL');
        proc.detach();
        void holder.forgetProcess(proc.holderProcessId);
        fn();
      };
      const killer = setTimeout(
        () => finish(() => reject(new Error('pi did not respond in time.'))),
        PROBE_TIMEOUT_MS,
      );
      proc.on('error', (err) => finish(() => reject(err)));
      proc.on('exit', (code, signal) => {
        finish(() =>
          reject(new Error(`pi exited before responding (code ${code}, signal ${signal}).`)),
        );
      });
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          (parsed as Record<string, unknown>).type === 'response' &&
          (parsed as Record<string, unknown>).id === 'refresh'
        ) {
          const data = (parsed as Record<string, unknown>).data;
          const models =
            typeof data === 'object' && data !== null
              ? (data as Record<string, unknown>).models
              : undefined;
          finish(() => resolve(normalizePiModels(models)));
        }
      });
      proc.stdin.on('error', () => undefined);
      proc.stdin.write(`${JSON.stringify({ id: 'refresh', type: 'get_available_models' })}\n`);
    });
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, ['--mode', 'rpc', '--session-id', crypto.randomUUID()], { cwd, env });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      fn();
    };

    const killer = setTimeout(() => finish(() => reject(new Error('pi did not respond in time.'))), PROBE_TIMEOUT_MS);

    child.on('error', (err) => finish(() => reject(err)));
    child.on('exit', (code, signal) => {
      finish(() => reject(new Error(`pi exited before responding (code ${code}, signal ${signal}).`)));
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return; // Never let one malformed line take down the probe.
      }
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as Record<string, unknown>).type === 'response' &&
        (parsed as Record<string, unknown>).id === 'refresh'
      ) {
        const data = (parsed as Record<string, unknown>).data;
        const models =
          typeof data === 'object' && data !== null
            ? (data as Record<string, unknown>).models
            : undefined;
        finish(() => resolve(normalizePiModels(models)));
      }
    });

    child.stdin.on('error', () => {
      // Prevent unhandled EPIPE if the subprocess exits before writing to stdin.
    });

    child.stdin.write(`${JSON.stringify({ id: 'refresh', type: 'get_available_models' })}\n`);
  });
}

/**
 * Ask the Claude Agent SDK for its model catalog outside any session.
 *
 * `query()` starts the real `claude` subprocess the moment it is called —
 * there is no lighter-weight "just ask the catalog" entry point — but a
 * prompt generator that never yields means no message is ever sent, so
 * nothing here is billed. Confirmed empirically (2026-09-11, against a real
 * authenticated CLI): calling `supportedModels()` on such a query resolves
 * normally in well under a second, and no new transcript appears under
 * `~/.claude/projects` for the probe's own `cwd` — the SDK's transcript
 * write is keyed to an actual turn being sent, not to the process starting.
 * `abortController.abort()` tears the subprocess down the moment the answer
 * (or the timeout below) arrives, the same handle `StructuredSession.terminate`
 * uses for a real session.
 */
export async function probeClaudeModels(
  executable: string,
  cwd: string,
  env: Record<string, string>,
  holder?: HolderService,
): Promise<ModelInfo[]> {
  const abortController = new AbortController();
  const neverYields: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<SDKUserMessage>>(() => {
            /* never resolves — no prompt is ever sent */
          }),
      };
    },
  };

  let spawnedHolderProc: HolderSpawnedProcess | null = null;
  const useHolder = holder?.isAvailable() === true;
  const q = query({
    prompt: neverYields,
    options: {
      cwd,
      env,
      abortController,
      pathToClaudeCodeExecutable: executable,
      ...(useHolder
        ? {
            spawnClaudeCodeProcess: (spawnOpts) => {
              const holderProm = holder.spawnProcess({
                argv: [spawnOpts.command, ...spawnOpts.args],
                cwd: spawnOpts.cwd || cwd,
                env: sanitizeHolderEnv(spawnOpts.env),
                mode: 'pipe',
                label: 'pa:probe:models:claude',
              });
              // Wrap async spawn into a synchronous SpawnedProcess proxy matching the SDK contract.
              return createAsyncHolderSpawnProxy(holderProm, (p) => {
                spawnedHolderProc = p;
              });
            },
          }
        : {}),
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('claude did not respond in time.')), PROBE_TIMEOUT_MS);
      q.supportedModels().then(resolve, reject);
    });
    return normalizeModels(models);
  } finally {
    if (timer) clearTimeout(timer);
    abortController.abort();
    const proc = spawnedHolderProc as HolderSpawnedProcess | null;
    if (proc) {
      proc.kill('SIGKILL');
      proc.detach();
      if (holder) void holder.forgetProcess(proc.holderProcessId);
    }
  }
}

function createAsyncHolderSpawnProxy(
  procPromise: Promise<HolderSpawnedProcess>,
  onReady: (proc: HolderSpawnedProcess) => void,
): SpawnedProcess {
  // Lazy synchronous Stream/EventEmitter wrapper so SDK's sync `spawnClaudeCodeProcess`
  // callback can spawn through the async Unix-socket holder cleanly.
  const emitter = new EventEmitter();
  const stdout = new PassThrough({ highWaterMark: 1024 * 1024 });
  const stderr = new PassThrough({ highWaterMark: 1024 * 1024 });
  let resolved: HolderSpawnedProcess | null = null;
  let killed = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let pendingKill: NodeJS.Signals | null = null;

  const stdin = new Writable({
    write(chunk, encoding, cb) {
      if (killed) {
        cb();
        return;
      }
      if (resolved) {
        resolved.stdin.write(chunk, encoding, () => cb());
      } else {
        void procPromise.then(
          (p) => {
            if (killed) cb();
            else p.stdin.write(chunk, encoding, () => cb());
          },
          () => cb(),
        );
      }
    },
    final(cb) {
      if (resolved) {
        resolved.stdin.end(() => cb());
      } else {
        void procPromise.then(
          (p) => p.stdin.end(() => cb()),
          () => cb(),
        );
      }
    },
  });
  stdin.on('error', () => undefined);

  void procPromise.then(
    (p) => {
      resolved = p;
      p.stdin.on('error', () => undefined);
      onReady(p);
      p.stdout.pipe(stdout);
      p.stderr.pipe(stderr);
      p.on('exit', (code, sig) => {
        exitCode = code;
        signalCode = sig;
        emitter.emit('exit', code, sig);
      });
      p.on('error', (err) => emitter.emit('error', err));
      if (pendingKill) {
        p.kill(pendingKill);
      }
    },
    (err) => {
      emitter.emit('error', err instanceof Error ? err : new Error(String(err)));
    },
  );

  const proxy: SpawnedProcess = {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      killed = true;
      if (resolved) return resolved.kill(signal);
      pendingKill = signal;
      return true;
    },
    on(
      event: 'exit' | 'error',
      listener:
        | ((code: number | null, signal: NodeJS.Signals | null) => void)
        | ((error: Error) => void),
    ): void {
      emitter.on(event, listener);
    },
    once(
      event: 'exit' | 'error',
      listener:
        | ((code: number | null, signal: NodeJS.Signals | null) => void)
        | ((error: Error) => void),
    ): void {
      emitter.once(event, listener);
    },
    off(
      event: 'exit' | 'error',
      listener:
        | ((code: number | null, signal: NodeJS.Signals | null) => void)
        | ((error: Error) => void),
    ): void {
      emitter.off(event, listener);
    },
  };
  return proxy;
}
