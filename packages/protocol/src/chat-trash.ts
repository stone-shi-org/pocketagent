import { z } from 'zod';

/**
 * Kind of deleted/removed chat held in the per-host recycle bin.
 *
 * - `planner`: a soft-deleted Pocket Agent chat (`planner_chats.deleted_at IS NOT NULL`).
 * - `session`: a removed coding-agent session snapshot (`trashed_sessions`) whose
 *   agent conversation id (`agent_session_id`) makes its on-disk transcript resumable.
 * - `conversation`: a hidden disk-only Claude Code conversation (`hidden_chats`)
 *   with no accompanying session snapshot (including chats removed before the
 *   recycle bin existed).
 */
export const TrashedChatKind = z.enum(['planner', 'session', 'conversation']);
export type TrashedChatKind = z.infer<typeof TrashedChatKind>;

export const TrashedChatItem = z.object({
  /** Unique list key (`<kind>:<id>`). */
  key: z.string().min(1),
  kind: TrashedChatKind,
  /** Primary id passed back to `POST /api/chats/trash/restore`. */
  id: z.string().min(1),
  title: z.string(),
  /** Epoch ms when the chat was deleted/removed from the sidebar. */
  deletedAt: z.number().int(),
  /** Epoch ms when the chat was created, or `null` when unavailable. */
  createdAt: z.number().int().nullable(),
  /** Epoch ms of the last activity before deletion. */
  updatedAt: z.number().int(),
  /** Coding-agent id (e.g. `claude`, `codex`, `agy`, `pi`, `opencode`), or `null` for Pocket Agent. */
  agent: z.string().nullable(),
  /** Human-readable agent label (e.g. `Pocket Agent`, `Claude Code`, `Codex`). */
  agentDisplayName: z.string(),
  /** Owning Pocket Agent / document workspace name, or project folder label for coding chats. */
  locationLabel: z.string().nullable(),
  /** Full working directory for coding chats (tooltip), or `null` for Pocket Agent chats. */
  cwd: z.string().nullable(),
  /** Pocket Agent workspace id for `planner` items (`null` if the agent was removed). */
  workspaceId: z.string().nullable(),
  /** Message count when known (e.g. disk-only Claude Code transcripts). */
  messageCount: z.number().int().nonnegative().nullable(),
  /** Scheduled job id when the chat originated from cron. */
  cronJobId: z.string().nullable(),
  /** Underlying coding-agent conversation id when known. */
  conversationId: z.string().nullable(),
  /** True when a Pocket Agent chat's owning workspace was deleted. */
  workspaceMissing: z.boolean().optional(),
});
export type TrashedChatItem = z.infer<typeof TrashedChatItem>;

export const TrashedChatListResponse = z.object({
  items: z.array(TrashedChatItem),
});
export type TrashedChatListResponse = z.infer<typeof TrashedChatListResponse>;

export const RestoreTrashedChatRequest = z.object({
  kind: TrashedChatKind,
  id: z.string().min(1).max(256),
});
export type RestoreTrashedChatRequest = z.infer<typeof RestoreTrashedChatRequest>;

export const RestoreTrashedChatResponse = z.object({
  ok: z.literal(true),
  kind: TrashedChatKind,
  /** Restored primary id (`chatId`, `sessionId`, or `conversationId`). */
  id: z.string().min(1),
  /** Underlying coding-agent conversation id when restoring a coding chat. */
  conversationId: z.string().nullable().optional(),
});
export type RestoreTrashedChatResponse = z.infer<typeof RestoreTrashedChatResponse>;
