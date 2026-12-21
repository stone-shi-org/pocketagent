import type { AgentEvent } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { SessionManager } from './manager.js';
import type { ConversationStore } from '../conversations/index.js';
import type { AgyTranscriptStore } from '../conversations/agy.js';
import type { PiTranscriptStore } from '../conversations/pi.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import {
  sliceEventsForWindow,
  type HistoryWindowOptions,
} from '../transcript-search/chunker.js';

export interface SessionHistoryDeps {
  sessions: SessionManager;
  conversations: ConversationStore;
  agyTranscripts: AgyTranscriptStore;
  piTranscripts: PiTranscriptStore;
  /** Optional fallback lookup for sessions pruned from `sessions` but still indexed in `transcript_sources`. */
  db?: Db;
  workspaces?: WorkspaceRegistry;
}

/**
 * The conversation behind a session, as renderable events.
 *
 * Extracted from `GET /api/sessions/:id/history` (`routes/sessions.ts`) so
 * the planner's `read_session_output` tool (PA-6) reads a session's
 * transcript through the exact same per-agent resolution the HTTP route
 * uses, rather than a second copy that quietly drifts from it. See that
 * route's doc comment for the full rationale: a *live*, non-resumed session
 * has no history here (its events are being streamed live; replaying from
 * disk would double every message), and each agent keeps its transcript in a
 * different store because none of them share an on-disk format.
 *
 * PA-321: optional `windowOpts` (`aroundEventId`, `aroundTurnIndex`, `all`,
 * `maxEvents`) enables jump-to-turn loading for matches that fall outside the
 * default tail-400 display window.
 */
export async function readSessionHistory(
  deps: SessionHistoryDeps,
  sessionId: string,
  windowOpts?: HistoryWindowOptions,
): Promise<{ conversationId: string | null; events: AgentEvent[] }> {
  let resumedFrom = deps.sessions.resumedConversationId(sessionId);
  let agent: string | undefined;
  let cwd: string | undefined;

  if (resumedFrom) {
    const info = deps.sessions.find(sessionId);
    agent = info?.agent;
    cwd = info?.cwd;
  } else if (deps.db && !deps.sessions.get(sessionId)) {
    // Fallback for historical sessions pruned by `pruneOldSessions` whose
    // derived `transcript_sources` entry still knows the stable conversation id.
    const indexed = deps.db
      .prepare(
        `SELECT agent, conversation_id, cwd FROM transcript_sources
         WHERE kind = 'coding' AND session_id = ? AND conversation_id IS NOT NULL
         LIMIT 1`,
      )
      .get(sessionId) as { agent: string; conversation_id: string; cwd: string | null } | undefined;
    if (indexed && indexed.cwd) {
      let allowed = true;
      if (deps.workspaces) {
        try {
          cwd = await deps.workspaces.resolveWorkspacePath(indexed.cwd);
        } catch {
          allowed = false;
        }
      } else {
        cwd = indexed.cwd;
      }
      if (allowed) {
        resumedFrom = indexed.conversation_id;
        agent = indexed.agent;
      }
    }
  }

  if (!resumedFrom) return { conversationId: null, events: [] };

  const events = await historyForAgent(deps, agent, resumedFrom, cwd, windowOpts);
  return { conversationId: resumedFrom, events };
}

async function historyForAgent(
  deps: SessionHistoryDeps,
  agent: string | undefined,
  conversationId: string,
  cwd: string | undefined,
  windowOpts?: HistoryWindowOptions,
): Promise<AgentEvent[]> {
  switch (agent) {
    case 'agy':
      return deps.agyTranscripts.history(conversationId, windowOpts);
    case 'pi':
      return cwd ? deps.piTranscripts.history(conversationId, cwd, windowOpts) : [];
    case 'codex': {
      const events = await deps.sessions.codexHistory(conversationId);
      return windowOpts ? sliceEventsForWindow(events, windowOpts) : events;
    }
    case 'opencode': {
      const events = await deps.sessions.opencodeHistory(conversationId);
      return windowOpts ? sliceEventsForWindow(events, windowOpts) : events;
    }
    default:
      return (await deps.conversations.history(conversationId, windowOpts)) ?? [];
  }
}
