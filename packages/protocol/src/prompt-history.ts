import { z } from 'zod';
import { LIMITS } from './limits.js';

/**
 * PA-242: Server-side prompt history & inline ghost-text autocomplete schemas.
 *
 * Scopes are always derived/validated server-side — never accepted as an
 * arbitrary free-form string:
 * - `'planner'`: shared across all Pocket Agent chats.
 * - `'code:<projectRoot>'`: per coding project, with worktrees rolled up to the
 *   main checkout and validated against `WorkspaceRegistry`.
 */

/** Maximum entries retained per scope; lowest recency rows are evicted. */
export const PROMPT_HISTORY_MAX_ENTRIES = 500;

export const PromptHistoryEntry = z.object({
  id: z.number().int().positive(),
  text: z.string(),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int(),
  useCount: z.number().int().positive(),
});
export type PromptHistoryEntry = z.infer<typeof PromptHistoryEntry>;

export const PromptHistoryListResponse = z.object({
  scope: z.string(),
  entries: z.array(PromptHistoryEntry),
});
export type PromptHistoryListResponse = z.infer<typeof PromptHistoryListResponse>;

export const PromptHistoryScopeSummary = z.object({
  scope: z.string(),
  count: z.number().int().nonnegative(),
  lastUsedAt: z.number().int(),
});
export type PromptHistoryScopeSummary = z.infer<typeof PromptHistoryScopeSummary>;

export const PromptHistoryScopesResponse = z.object({
  totalCount: z.number().int().nonnegative(),
  scopes: z.array(PromptHistoryScopeSummary),
});
export type PromptHistoryScopesResponse = z.infer<typeof PromptHistoryScopesResponse>;

export const RecordPromptHistoryRequest = z
  .object({
    scope: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    chatId: z.string().min(1).optional(),
    projectPath: z.string().min(1).optional(),
    text: z.string().min(1).max(LIMITS.maxInputChars).optional(),
    entries: z
      .array(z.string().min(1).max(LIMITS.maxInputChars))
      .max(PROMPT_HISTORY_MAX_ENTRIES)
      .optional(),
    migrate: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.scope !== undefined ||
      data.sessionId !== undefined ||
      data.chatId !== undefined ||
      data.projectPath !== undefined,
    { message: 'One of scope, sessionId, chatId, or projectPath is required.' },
  )
  .refine(
    (data) => data.text !== undefined || (data.entries !== undefined && data.entries.length > 0),
    { message: 'Either text or a non-empty entries array is required.' },
  );
export type RecordPromptHistoryRequest = z.infer<typeof RecordPromptHistoryRequest>;

export const RecordPromptHistoryResponse = z.object({
  scope: z.string(),
  entry: PromptHistoryEntry.nullable().optional(),
  recorded: z.number().int().nonnegative(),
});
export type RecordPromptHistoryResponse = z.infer<typeof RecordPromptHistoryResponse>;

export const DeletePromptHistoryResponse = z.object({
  deleted: z.number().int().nonnegative(),
});
export type DeletePromptHistoryResponse = z.infer<typeof DeletePromptHistoryResponse>;

/**
 * PA-243: Project-level vocabulary loaded once with a session or project for
 * zero-network mid-word completion (project relative file paths and local git
 * branch names).
 */
export const PromptVocabularyResponse = z.object({
  files: z.array(z.string()),
  branches: z.array(z.string()),
});
export type PromptVocabularyResponse = z.infer<typeof PromptVocabularyResponse>;
