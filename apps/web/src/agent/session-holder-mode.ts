import type { SessionHolderDirectReason, SessionHolderMode, SessionInfo } from '@pocketagent/protocol';

export interface SessionHolderModePresentation {
  mode: SessionHolderMode;
  label: string;
  tooltip: string;
}

/**
 * PA-290: Formats the session header / fleet card restart-survival indicator
 * from the session's recorded mode (`holderMode` / `holderProcessId`) and
 * direct-mode reason (`holderDirectReason`).
 */
export function describeSessionHolderMode(
  session: Pick<SessionInfo, 'transport' | 'holderMode' | 'holderProcessId' | 'holderDirectReason'>,
): SessionHolderModePresentation | null {
  if (session.transport !== 'structured') return null;

  const isHeld =
    session.holderMode === 'held' ||
    (session.holderMode === undefined &&
      typeof session.holderProcessId === 'string' &&
      session.holderProcessId.length > 0);

  if (isHeld) {
    return {
      mode: 'held',
      label: 'Held',
      tooltip:
        'Held by the session holder — this agent keeps running across PocketAgent restarts and reattaches automatically.',
    };
  }

  return {
    mode: 'direct',
    label: 'Direct',
    tooltip: formatDirectTooltip(session.holderDirectReason ?? null),
  };
}

function formatDirectTooltip(reason: SessionHolderDirectReason | null): string {
  switch (reason) {
    case 'setting_disabled':
      return 'Direct — will stop if PocketAgent restarts ("Keep agents running across restarts" was off when started).';
    case 'engine_unsupported':
      return 'Direct — will stop if PocketAgent restarts (this agent engine does not support the session holder yet).';
    case 'holder_not_configured':
      return 'Direct — will stop if PocketAgent restarts (no session holder is configured on this host).';
    case 'holder_unreachable':
      return 'Direct — will stop if PocketAgent restarts (the session holder was unreachable when started).';
    case 'holder_incompatible':
      return 'Direct — will stop if PocketAgent restarts (the session holder protocol version is incompatible).';
    case 'reattach_failed':
      return 'Direct — could not reattach to the previous held process after restart; running directly.';
    case 'terminal_transport':
      return 'Direct — terminal sessions use the configured process backend rather than the session holder.';
    default:
      return 'Direct — will stop if PocketAgent restarts.';
  }
}
