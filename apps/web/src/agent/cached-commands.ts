import { useEffect, useState } from 'react';
import type { AgentCommandsResponse, SlashCommandInfo } from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';

export interface CachedCommandsState {
  commands: SlashCommandInfo[];
  exactCwd: boolean;
  updatedAt: number | null;
}

const EMPTY_CACHED_COMMANDS: CachedCommandsState = {
  commands: [],
  exactCwd: false,
  updatedAt: null,
};

export const STALE_CACHED_NOTICE = 'Cached from last session — may change once live';
export const STALE_OTHER_WORKSPACE_NOTICE = 'Cached from another workspace — may change once live';

/**
 * Resolve which slash-command list a composer should render, and whether that
 * list is a possibly-stale cache rather than an authoritative live snapshot
 * (PA-231).
 *
 * - When a live session has already emitted `commands_available`, its list wins
 *   immediately and is NOT marked stale (even when empty).
 * - While a live session is still starting (`!commandsLive`), or when viewing a
 *   finished chat (`ChatPreviewPane`) or an exited session (`!sessionAlive`),
 *   the server-cached list for `(agentId, cwd)` fills the `/` picker and is
 *   marked stale until the live session's own list replaces it.
 * - For an exited session whose buffer already observed `commands_available`
 *   for the same agent, we keep that list and mark it stale because resuming
 *   will start a new process. If the user switches "Continue as <other agent>",
 *   the cached list for the chosen target agent replaces it.
 */
export function resolveEffectiveSlashCommands(input: {
  liveCommands: readonly SlashCommandInfo[];
  commandsLive: boolean;
  sessionAlive: boolean;
  switchingResumeAgent?: boolean;
  cached: CachedCommandsState;
}): {
  commands: SlashCommandInfo[];
  stale: boolean;
  staleNotice?: string;
} {
  const {
    liveCommands,
    commandsLive,
    sessionAlive,
    switchingResumeAgent = false,
    cached,
  } = input;

  if (sessionAlive && commandsLive) {
    return { commands: [...liveCommands], stale: false };
  }

  if (!sessionAlive && commandsLive && !switchingResumeAgent && liveCommands.length > 0) {
    return {
      commands: [...liveCommands],
      stale: true,
      staleNotice: STALE_CACHED_NOTICE,
    };
  }

  if (cached.commands.length > 0) {
    return {
      commands: [...cached.commands],
      stale: true,
      staleNotice: cached.exactCwd ? STALE_CACHED_NOTICE : STALE_OTHER_WORKSPACE_NOTICE,
    };
  }

  return { commands: [], stale: false };
}

/**
 * Fetch the server's read-only cached slash-command list for `(agentId, cwd)`
 * via `GET /api/agents/:id/commands?cwd=`.
 *
 * Non-fatal on error (e.g. an older host returning 404 yields an empty list,
 * matching `getFleetMcp` / `listSessionArtifacts`). Never triggers a CLI
 * subprocess on the server.
 */
export function useCachedAgentCommands(
  api: Pick<ApiClient, 'getAgentCommands'>,
  agentId: string | null | undefined,
  cwd: string | null | undefined,
  enabled = true,
): CachedCommandsState {
  const [state, setState] = useState<CachedCommandsState>(EMPTY_CACHED_COMMANDS);

  useEffect(() => {
    if (!enabled || !agentId) {
      setState(EMPTY_CACHED_COMMANDS);
      return;
    }
    let cancelled = false;
    void api
      .getAgentCommands(agentId, cwd ?? undefined)
      .then((res: AgentCommandsResponse) => {
        if (cancelled) return;
        setState({
          commands: res.commands,
          exactCwd: res.exactCwd,
          updatedAt: res.updatedAt,
        });
      })
      .catch(() => {
        if (!cancelled) setState(EMPTY_CACHED_COMMANDS);
      });
    return () => {
      cancelled = true;
    };
  }, [api, agentId, cwd, enabled]);

  return state;
}
