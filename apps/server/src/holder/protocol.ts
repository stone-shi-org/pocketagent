import type {
  HostCompatibility,
  ProtocolRange,
} from '@pocketagent/protocol';

/** Latest wire protocol version spoken by this PocketAgent holder client. */
export const HOLDER_PROTOCOL_VERSION = 3;

/**
 * Compatibility window (PA-292): holder protocol changes are strictly additive,
 * and the server supports the current protocol version plus two previous versions.
 */
export const HOLDER_PROTOCOL_PREVIOUS_SUPPORTED = 2;
export const HOLDER_PROTOCOL_MIN_SUPPORTED = Math.max(
  1,
  HOLDER_PROTOCOL_VERSION - HOLDER_PROTOCOL_PREVIOUS_SUPPORTED,
);
export const HOLDER_PROTOCOL_SUPPORTED_RANGE: ProtocolRange = {
  min: HOLDER_PROTOCOL_MIN_SUPPORTED,
  max: HOLDER_PROTOCOL_VERSION,
};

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

export interface HolderWireLastUpgrade {
  fromVersion: string;
  toVersion: string;
  processesKept: number;
  upgradedAtMs: number;
}

export interface HolderHelloResponse {
  holderVersion: string;
  protocol: ProtocolRange;
  /** Highest protocol version supported by both this server and the running holder. */
  negotiatedProtocol: number;
  pid: number;
  processCount: number;
  maxProcesses: number;
  bufferBytes: number;
  exitRetentionSecs: number;
  /** Protocol v2+: true when the holder can perform an in-place `execve` handoff. */
  supportsInPlaceUpgrade: boolean;
  /** Protocol v2+: most recent in-place upgrade performed by this holder process, if any. */
  lastUpgrade: HolderWireLastUpgrade | null;
  /** Protocol v3+: true when the holder supports `mode: 'pty'` and `resize`. */
  supportsPty: boolean;
  /** Protocol v3+: container image semver reported by Docker `runner` (`--image-version`), or null. */
  runnerImageVersion: string | null;
}

export interface HolderSpawnParams {
  argv: string[];
  env?: Record<string, string>;
  cwd: string;
  mode?: 'pipe' | 'pty';
  cols?: number;
  rows?: number;
  label?: string;
}

export interface HolderResizeResponse {
  id: string;
  cols: number;
  rows: number;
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
  mode?: 'pipe' | 'pty';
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

export interface HolderUpgradeResult {
  executing: true;
  fromVersion: string;
  toVersion: string;
  processCount: number;
}

export interface HolderShutdownResponse {
  shuttingDown: boolean;
  exitCode: number;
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

export interface HolderUpgradeStartingEvent {
  event: 'upgrade_starting';
  fromVersion: string;
  toVersion: string;
  processCount: number;
}

export type HolderStreamEvent =
  | HolderOutputEvent
  | HolderReplayEndEvent
  | HolderExitEvent
  | HolderDetachedEvent
  | HolderUpgradeStartingEvent;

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

export type HolderProtocolCompatibility =
  | {
      readonly compatible: true;
      readonly clientVersion: number;
      readonly negotiatedVersion: number;
      readonly hostRange: ProtocolRange;
    }
  | Extract<HostCompatibility, { compatible: false }>;

/**
 * Checks whether `pa-holder`'s advertised protocol range intersects this
 * server's supported range (`HOLDER_PROTOCOL_SUPPORTED_RANGE`: current plus
 * two previous additive protocol versions, PA-292).
 */
export function checkHolderProtocol(
  holderRange: ProtocolRange | null,
  serverRange: ProtocolRange = HOLDER_PROTOCOL_SUPPORTED_RANGE,
): HolderProtocolCompatibility {
  if (holderRange === null) {
    return {
      compatible: false,
      reason: 'unreachable',
      clientVersion: serverRange.max,
      hostRange: null,
    };
  }
  if (holderRange.min > serverRange.max) {
    return {
      compatible: false,
      reason: 'below_min',
      clientVersion: serverRange.max,
      hostRange: holderRange,
    };
  }
  if (holderRange.max < serverRange.min) {
    return {
      compatible: false,
      reason: 'above_max',
      clientVersion: serverRange.min,
      hostRange: holderRange,
    };
  }
  const negotiatedVersion = Math.min(serverRange.max, holderRange.max);
  return {
    compatible: true,
    clientVersion: negotiatedVersion,
    negotiatedVersion,
    hostRange: holderRange,
  };
}

export function describeHolderIncompatibility(
  compatibility: Extract<HostCompatibility, { compatible: false }>,
  serverRange: ProtocolRange = HOLDER_PROTOCOL_SUPPORTED_RANGE,
): string {
  if (compatibility.reason === 'unreachable' || compatibility.hostRange === null) {
    return 'Session holder did not report a valid protocol range.';
  }
  const { min, max } = compatibility.hostRange;
  const holderSpan = min === max ? `v${min}` : `v${min}–v${max}`;
  const serverSpan =
    serverRange.min === serverRange.max
      ? `v${serverRange.min}`
      : `v${serverRange.min}–v${serverRange.max}`;
  if (compatibility.reason === 'below_min') {
    return `PocketAgent supports holder protocol ${serverSpan}, but pa-holder requires ${holderSpan}. Upgrade PocketAgent.`;
  }
  return `PocketAgent supports holder protocol ${serverSpan}, but pa-holder only speaks ${holderSpan}. Upgrade pa-holder.`;
}
