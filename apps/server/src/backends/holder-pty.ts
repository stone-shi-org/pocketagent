import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import {
  HolderClient,
  HolderError,
  holderLabelForSession,
  HOLDER_SESSION_LABEL_PREFIX,
  sanitizeHolderEnv,
  type HolderService,
  type HolderSignalName,
  type HolderStreamEvent,
} from '../holder/index.js';
import type { ExitListener, ProcessBackend, ProcessHandle, ProcessSpec } from './types.js';

const ALLOWED_SIGNALS = new Set<string>([
  'SIGTERM',
  'SIGKILL',
  'SIGINT',
  'SIGHUP',
  'SIGUSR1',
  'SIGUSR2',
  'SIGSTOP',
  'SIGCONT',
  'SIGQUIT',
]);

function signalNameToNumber(name: string | null): number | null {
  if (!name) return null;
  const signals = os.constants.signals as Record<string, number>;
  return typeof signals[name] === 'number' ? signals[name]! : null;
}

/**
 * PA-293: `ProcessHandle` backed by a `mode: 'pty'` process inside `pa-holder`.
 *
 * Used for terminal sessions in Docker two-container deployments (`runner` +
 * `server`), where tmux across containers is fragile and holder PTY mode keeps
 * interactive shells and terminal sessions alive across server container
 * recreates and holder in-place upgrades.
 */
export class HolderPtyHandle implements ProcessHandle {
  readonly pid: number;
  readonly externalId: string;

  private readonly client: HolderClient;
  private readonly onProcessExited?: (holderProcessId: string) => void;
  private readonly decoder = new StringDecoder('utf8');
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: ExitListener[] = [];
  private pendingOutput: string[] = [];
  private exitedInfo: { exitCode: number | null; signal: number | null } | null = null;
  private detached = false;

  constructor(
    client: HolderClient,
    holderProcessId: string,
    pid: number,
    initialEvents: HolderStreamEvent[],
    onProcessExited?: (holderProcessId: string) => void,
  ) {
    this.client = client;
    this.externalId = holderProcessId;
    this.pid = pid;
    this.onProcessExited = onProcessExited;

    this.client.onEvent((ev) => this.handleEvent(ev));
    this.client.onClose(() => {
      if (this.detached || this.exitedInfo !== null) return;
      // Unexpected holder socket close (e.g. holder crashed).
      this.notifyExit(null, null);
    });

    for (const ev of initialEvents) {
      this.handleEvent(ev);
    }
  }

  write(data: string): void {
    if (this.detached || this.exitedInfo !== null) return;
    void this.client.write(this.externalId, data).catch(() => undefined);
  }

  resize(cols: number, rows: number): void {
    if (this.detached || this.exitedInfo !== null) return;
    void this.client.resize(this.externalId, cols, rows).catch(() => undefined);
  }

  kill(signal: NodeJS.Signals): void {
    if (this.detached || this.exitedInfo !== null) return;
    const sigName: HolderSignalName = ALLOWED_SIGNALS.has(signal)
      ? (signal as HolderSignalName)
      : 'SIGTERM';
    void this.client.signal(this.externalId, sigName).catch(() => undefined);
  }

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
    if (this.pendingOutput.length > 0) {
      const queued = this.pendingOutput;
      this.pendingOutput = [];
      for (const chunk of queued) {
        listener(chunk);
      }
    }
  }

  onExit(listener: ExitListener): void {
    this.exitListeners.push(listener);
    if (this.exitedInfo !== null) {
      listener(this.exitedInfo.exitCode, this.exitedInfo.signal);
    }
  }

  detach(): void {
    if (this.detached) return;
    this.detached = true;
    this.client.close();
  }

  private handleEvent(event: HolderStreamEvent): void {
    if (event.event === 'upgrade_starting') return;
    if (event.id !== this.externalId) return;
    switch (event.event) {
      case 'output': {
        const text = this.decoder.write(event.data);
        if (text.length === 0) return;
        if (this.dataListeners.length === 0) {
          this.pendingOutput.push(text);
        } else {
          for (const listener of this.dataListeners) listener(text);
        }
        break;
      }
      case 'exit': {
        const tail = this.decoder.end();
        if (tail.length > 0) {
          if (this.dataListeners.length === 0) {
            this.pendingOutput.push(tail);
          } else {
            for (const listener of this.dataListeners) listener(tail);
          }
        }
        this.notifyExit(event.exitCode, signalNameToNumber(event.signal));
        this.client.close();
        this.onProcessExited?.(this.externalId);
        break;
      }
      case 'detached': {
        this.detached = true;
        this.client.close();
        break;
      }
      case 'replay_end':
        break;
    }
  }

  private notifyExit(exitCode: number | null, signal: number | null): void {
    if (this.exitedInfo !== null) return;
    this.exitedInfo = { exitCode, signal };
    for (const listener of this.exitListeners) {
      listener(exitCode, signal);
    }
  }
}

/**
 * PA-293: `ProcessBackend` that spawns and reattaches PTY terminal sessions
 * inside `pa-holder` (`mode: 'pty'`). Native deployments keep `TmuxBackend`;
 * Docker two-container deployments use this backend automatically so terminal
 * sessions survive server container recreates and in-place holder upgrades.
 */
export class HolderPtyBackend implements ProcessBackend {
  readonly id = 'holder' as const;
  readonly displayName = 'Session Holder (PTY)';
  readonly survivesServerRestart = true;

  constructor(private readonly holder: HolderService) {}

  async checkAvailable(): Promise<{ available: boolean; reason?: string }> {
    if (!this.holder.configured) {
      return { available: false, reason: 'Session holder is not configured.' };
    }
    if (!this.holder.supportsPty) {
      return {
        available: false,
        reason: 'Connected pa-holder does not support protocol v3 PTY mode.',
      };
    }
    return { available: true };
  }

  async start(spec: ProcessSpec): Promise<ProcessHandle> {
    const socketPath = this.holder.socketPath;
    if (!socketPath) {
      throw new HolderError('not_configured', 'Session holder is not configured.');
    }
    const client = await HolderClient.connect(socketPath, { timeoutMs: 5_000 });
    try {
      const hello = await client.hello();
      if (!hello.supportsPty) {
        throw new HolderError(
          'unsupported_mode',
          'Connected pa-holder does not support PTY mode (requires protocol v3).',
        );
      }

      const runnerPath = this.holder.getRunnerEnv().path;
      const env = sanitizeHolderEnv({
        ...spec.env,
        ...(runnerPath ? { PATH: runnerPath } : {}),
        TERM: spec.env.TERM || 'xterm-256color',
      });

      const spawned = await client.spawn({
        argv: [spec.command, ...spec.args],
        env,
        cwd: spec.cwd,
        mode: 'pty',
        cols: spec.cols,
        rows: spec.rows,
        label: holderLabelForSession(spec.sessionId),
      });

      const buffered: HolderStreamEvent[] = [];
      let attached = false;
      const off = client.onEvent((ev) => {
        if (!attached) buffered.push(ev);
      });
      await client.attach(spawned.id, 0);
      attached = true;
      off();

      return new HolderPtyHandle(client, spawned.id, spawned.pid, buffered, (id) => {
        void this.holder.forgetProcess(id);
      });
    } catch (err) {
      client.close();
      throw err;
    }
  }

  async recover(externalId: string, _spec: ProcessSpec): Promise<ProcessHandle | null> {
    const socketPath = this.holder.socketPath;
    if (!socketPath) return null;
    const client = await HolderClient.connect(socketPath, { timeoutMs: 5_000 });
    try {
      await client.hello();
      const buffered: HolderStreamEvent[] = [];
      let attached = false;
      const off = client.onEvent((ev) => {
        if (!attached) buffered.push(ev);
      });
      const attachInfo = await client.attach(externalId, 0);
      attached = true;
      off();

      if (attachInfo.exited) {
        client.close();
        void this.holder.forgetProcess(externalId);
        return null;
      }

      return new HolderPtyHandle(client, attachInfo.id, attachInfo.pid, buffered, (id) => {
        void this.holder.forgetProcess(id);
      });
    } catch (err) {
      client.close();
      if (err instanceof HolderError && err.code === 'not_found') {
        return null;
      }
      throw err;
    }
  }

  async listRecoverable(): Promise<string[]> {
    if (!this.holder.isAvailable()) return [];
    const procs = await this.holder.listProcesses(HOLDER_SESSION_LABEL_PREFIX);
    return procs.filter((p) => !p.exited && p.mode === 'pty').map((p) => p.id);
  }
}
