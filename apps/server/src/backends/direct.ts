import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
import {
  isAlreadyGoneError,
  killProcessTree,
  logKillError,
  type ProcessTreeExecFile,
  type ProcessTreeLogger,
} from '../process-tree.js';
import type { ExitListener, ProcessBackend, ProcessHandle, ProcessSpec } from './types.js';

export interface DirectProcessHandleOptions {
  logger?: ProcessTreeLogger;
  /** Injectable for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Injectable for tests; defaults to `killProcessTree`. */
  killTree?: typeof killProcessTree;
  /** Injectable for tests; forwarded to `killProcessTree`. */
  execFile?: ProcessTreeExecFile;
}

export interface DirectPtyBackendOptions extends DirectProcessHandleOptions {
  /** Injectable for tests; defaults to `pty.spawn`. */
  spawnPty?: typeof pty.spawn;
}

/**
 * Forks the agent directly from this process with node-pty.
 *
 * Simple and dependency-free, but the process is our child: it cannot outlive
 * the server. That is a deliberate, visible trade-off rather than a bug — see
 * TmuxBackend for the durable option.
 */
export class DirectProcessHandle implements ProcessHandle {
  readonly externalId = null;
  private proc: IPty | null;
  private readonly logger: ProcessTreeLogger | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly killTree: typeof killProcessTree;
  private readonly execFile: ProcessTreeExecFile | undefined;

  constructor(proc: IPty, options: DirectProcessHandleOptions = {}) {
    this.proc = proc;
    this.logger = options.logger;
    this.platform = options.platform ?? process.platform;
    this.killTree = options.killTree ?? killProcessTree;
    this.execFile = options.execFile;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  write(data: string): void {
    this.proc?.write(data);
  }

  resize(cols: number, rows: number): void {
    try {
      this.proc?.resize(cols, rows);
    } catch {
      // The process can exit between our check and the ioctl.
    }
  }

  kill(signal: NodeJS.Signals): void {
    const proc = this.proc;
    if (!proc) return;
    const pid = proc.pid;
    if (this.platform === 'win32') {
      try {
        // node-pty's WindowsTerminal.kill throws "Signals not supported on
        // windows." whenever a signal argument is passed.
        proc.kill();
      } catch (err) {
        if (!isAlreadyGoneError(err)) {
          logKillError(this.logger, { pid, signal, err }, 'failed to kill PTY process');
        }
      }
      this.killTree(pid, {
        signal,
        logger: this.logger,
        platform: this.platform,
        ...(this.execFile ? { execFile: this.execFile } : {}),
      });
      return;
    }

    try {
      proc.kill(signal);
    } catch (err) {
      if (!isAlreadyGoneError(err)) {
        logKillError(this.logger, { pid, signal, err }, 'failed to signal PTY process');
      }
    }
  }

  onData(listener: (data: string) => void): void {
    this.proc?.onData(listener);
  }

  onExit(listener: ExitListener): void {
    this.proc?.onExit(({ exitCode, signal }) => {
      this.proc = null;
      listener(exitCode, signal ?? null);
    });
  }

  detach(): void {
    // There is no detaching from a child process; the caller terminates first.
    this.proc = null;
  }
}

export class DirectPtyBackend implements ProcessBackend {
  readonly id = 'direct' as const;
  readonly displayName = 'Direct (node-pty)';
  readonly survivesServerRestart = false;
  private readonly options: DirectPtyBackendOptions;

  constructor(options: DirectPtyBackendOptions = {}) {
    this.options = options;
  }

  async checkAvailable(): Promise<{ available: boolean }> {
    return { available: true };
  }

  async start(spec: ProcessSpec): Promise<ProcessHandle> {
    const spawnFn = this.options.spawnPty ?? pty.spawn;
    const proc = spawnFn(spec.command, spec.args, {
      name: 'xterm-256color',
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: spec.env,
    });
    return new DirectProcessHandle(proc, this.options);
  }
}
