import type { ConnectionState } from '../api/ws-client.js';
import {
  formatTerminalDiffPromptPaste,
  type NativeDiffAskAgentDetail,
} from '../native-bridge.js';

export interface TerminalDiffPromptNotice {
  readonly location: string;
  readonly text: string;
  readonly reason: string;
}

export interface DeliverTerminalDiffPromptParams {
  readonly sessionId: string;
  readonly hubHostId?: string | null;
  readonly active: boolean;
  readonly alive: boolean;
  readonly connection: ConnectionState;
  readonly canSendInput: boolean;
  readonly candidate: NativeDiffAskAgentDetail | null;
  readonly consumePending: () => NativeDiffAskAgentDetail | null;
  readonly sendInput: (data: string) => void;
  readonly onInserted: (info: { location: string; plainText: string }) => void;
  readonly onUnavailable: (notice: TerminalDiffPromptNotice) => void;
}

export type TerminalDiffPromptDeliveryResult =
  | 'ignored'
  | 'deferred'
  | 'inserted'
  | 'unavailable'
  | 'empty';

export function formatDiffReferenceLocation(detail: NativeDiffAskAgentDetail): string {
  const path = detail.filePath.trim();
  if (!path) return 'diff line';
  return typeof detail.lineNumber === 'number' && detail.lineNumber > 0
    ? `${path}:${detail.lineNumber}`
    : path;
}

/**
 * Coordinates safe delivery of a native `pocketagent:native-diff-ask-agent`
 * prompt into a PTY `TerminalPage` (PA-362).
 *
 * - Connected alive terminal: consumes the pending prompt and inserts it via
 *   bracketed paste (`\x1b[200~ ... \x1b[201~`) with all newlines/control
 *   sequences stripped so it NEVER executes or auto-submits.
 * - Alive but still connecting/reconnecting: leaves the pending prompt queued
 *   until the WebSocket connects or the session exits.
 * - Exited/killed terminal: consumes the pending prompt without calling
 *   `sendInput` and surfaces an explicit copyable fallback notice instead of
 *   silently dropping the reference or claiming delivery succeeded.
 */
export function deliverTerminalDiffPrompt(
  params: DeliverTerminalDiffPromptParams,
): TerminalDiffPromptDeliveryResult {
  const { candidate } = params;
  if (!candidate) return 'ignored';
  if (candidate.kind !== 'session') return 'ignored';
  if (candidate.sessionId !== params.sessionId) return 'ignored';

  const detailHost = candidate.hostId?.trim() || null;
  const targetHost = params.hubHostId?.trim() || null;
  if (detailHost && targetHost && detailHost !== targetHost) {
    return 'ignored';
  }

  if (!params.active) {
    return 'deferred';
  }

  const location = formatDiffReferenceLocation(candidate);

  if (!params.alive) {
    const consumed = params.consumePending() ?? candidate;
    const formatted = formatTerminalDiffPromptPaste(consumed.promptText);
    params.onUnavailable({
      location,
      text: formatted?.plainText ?? consumed.promptText,
      reason: `Terminal session is not running — diff reference (${location}) was not inserted.`,
    });
    return 'unavailable';
  }

  if (params.connection !== 'connected' || !params.canSendInput) {
    return 'deferred';
  }

  const consumed = params.consumePending() ?? candidate;
  const formatted = formatTerminalDiffPromptPaste(consumed.promptText);
  if (!formatted) {
    params.onUnavailable({
      location,
      text: consumed.promptText,
      reason: `Could not insert empty diff reference (${location}) into terminal.`,
    });
    return 'empty';
  }

  params.sendInput(formatted.bracketedPaste);
  params.onInserted({ location, plainText: formatted.plainText });
  return 'inserted';
}
