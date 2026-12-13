import {
  negotiateProtocol,
  type HostCompatibility,
  type ProtocolRange,
} from '@pocketagent/protocol';

/** Wire protocol version spoken by this PocketAgent holder client. */
export const HOLDER_PROTOCOL_VERSION = 1;

export type HolderSignalName =
  | 'SIGTERM'
  | 'SIGKILL'
  | 'SIGINT'
  | 'SIGHUP'
  | 'SIGUSR1'
  | 'SIGUSR2'
  | 'SIGSTOP'
  | 'SIGCONT'
  | 'SIGQUIT';

export type HolderOutputStream = 'stdout' | 'stderr';

export interface HolderHelloResponse {
  holderVersion: string;
  protocol: ProtocolRange;
  pid: number;
  processCount: number;
  maxProcesses: number;
  bufferBytes: number;
  exitRetentionSecs: number;
}

export interface HolderSpawnParams {
  argv: string[];
  env?: Record<string, string>;
  cwd: string;
  mode?: 'pipe' | 'pty';
  label?: string;
}

export interface HolderSpawnResponse {
  id: string;
  pid: number;
  label: string | null;
  seq: number;
}

export interface HolderAttachResponse {
  id: string;
  pid: number;
  label: string | null;
  fromSeq: number;
  toSeq: number;
  firstRetainedSeq: number;
  truncated: boolean;
  droppedChunks: number;
  droppedBytes: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
}

export interface HolderProcessSummary {
  id: string;
  label: string | null;
  pid: number;
  seq: number;
  firstRetainedSeq: number;
  bufferedBytes: number;
  droppedChunks: number;
  attached: boolean;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  startedAtMs: number;
  exitedAtMs: number | null;
}

export interface HolderSignalResponse {
  id: string;
  signaled: boolean;
  alreadyExited: boolean;
}

export interface HolderOutputEvent {
  event: 'output';
  id: string;
  stream: HolderOutputStream;
  seq: number;
  data: Buffer;
  replay: boolean;
}

export interface HolderReplayEndEvent {
  event: 'replay_end';
  id: string;
  seq: number;
  firstRetainedSeq: number;
  truncated: boolean;
  droppedChunks: number;
  droppedBytes: number;
}

export interface HolderExitEvent {
  event: 'exit';
  id: string;
  exitCode: number | null;
  signal: string | null;
}

export interface HolderDetachedEvent {
  event: 'detached';
  id: string;
  reason: string;
}

export type HolderStreamEvent =
  | HolderOutputEvent
  | HolderReplayEndEvent
  | HolderExitEvent
  | HolderDetachedEvent;

export class HolderError extends Error {
  override readonly name: string = 'HolderError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class HolderProtocolError extends HolderError {
  override readonly name: string = 'HolderProtocolError';
  constructor(
    readonly compatibility: Extract<HostCompatibility, { compatible: false }>,
    message: string,
  ) {
    super('protocol_incompatible', message);
  }
}

/**
 * Checks whether this server's holder client (`HOLDER_PROTOCOL_VERSION`) falls
 * within the protocol range advertised by `pa-holder`'s `hello` response.
 * Reuses PA-61's pure `negotiateProtocol` helper so protocol-range checks
 * across PocketAgent share one definition.
 */
export function checkHolderProtocol(holderRange: ProtocolRange | null): HostCompatibility {
  return negotiateProtocol(HOLDER_PROTOCOL_VERSION, holderRange);
}

export function describeHolderIncompatibility(
  compatibility: Extract<HostCompatibility, { compatible: false }>,
): string {
  if (compatibility.reason === 'unreachable' || compatibility.hostRange === null) {
    return 'Session holder did not report a valid protocol range.';
  }
  const { min, max } = compatibility.hostRange;
  const span = min === max ? `v${min}` : `v${min}–v${max}`;
  if (compatibility.reason === 'below_min') {
    return `PocketAgent speaks holder protocol v${compatibility.clientVersion}, but pa-holder requires ${span}. Upgrade PocketAgent.`;
  }
  return `PocketAgent speaks holder protocol v${compatibility.clientVersion}, but pa-holder only speaks ${span}. Upgrade pa-holder.`;
}
