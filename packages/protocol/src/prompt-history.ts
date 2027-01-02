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

export const AutocompleteDevice = z.enum(['desktop', 'tablet', 'phone']);
export type AutocompleteDevice = z.infer<typeof AutocompleteDevice>;

export const AutocompleteContextLevel = z.enum(['basic', 'rich']);
export type AutocompleteContextLevel = z.infer<typeof AutocompleteContextLevel>;
export const DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL: AutocompleteContextLevel = 'basic';

/**
 * PA-244 / PA-246 / PA-247: Request body for `POST /api/complete` — model-backed inline
 * prompt continuation (3-8 words) when local phases 1-2 have nothing to show,
 * or a lightweight `warmup: true` call on prompt-box focus.
 *
 * Never logged server-side (drafts, context, and completions are never written
 * to logs). Raw tool output, attachments, and note content are never sent.
 */
export const PromptCompletionRequest = z.object({
  text: z.string().max(LIMITS.maxInputChars).default(''),
  scope: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  chatId: z.string().min(1).optional(),
  projectPath: z.string().min(1).optional(),
  lastAssistantReply: z.string().max(4000).optional(),
  recentPrompts: z.array(z.string().max(1000)).max(10).optional(),
  /** PA-247: Last two user prompts of this chat (stripped of attachments/notes), fallback when server transcript is empty. */
  recentUserPrompts: z.array(z.string().max(1000)).max(2).optional(),
  /** PA-247: File names touched in the last turn (from tool-call inputs only, never tool output), fallback when server transcript is empty. */
  touchedFiles: z.array(z.string().max(300)).max(20).optional(),
  warmup: z.boolean().optional(),
  /** PA-246: Client form factor for server-side request metrics (`desktop` / `phone`). */
  device: AutocompleteDevice.optional(),
  /**
   * PA-246 / PA-247: Deprecated client hint accepted for backwards compatibility
   * only. Ignored server-side — the server's `autocompleteContextLevel` setting
   * is strictly authoritative so clients can never opt into `'rich'` without
   * the operator's server-side opt-in.
   */
  contextLevel: AutocompleteContextLevel.optional(),
});
export type PromptCompletionRequest = z.infer<typeof PromptCompletionRequest>;

export const PromptCompletionWireMode = z.enum(['completions', 'chat-completions', 'gemini']);
export type PromptCompletionWireMode = z.infer<typeof PromptCompletionWireMode>;

export const PromptCompletionResponse = z.object({
  /** Continuation suffix to append after `text`, or empty string when none applies. */
  completion: z.string(),
  /** Measured upstream latency in milliseconds, or null when skipped/failed. */
  latencyMs: z.number().int().nonnegative().nullable(),
  /** Upstream wire endpoint that answered, or null when skipped/failed. */
  wireMode: PromptCompletionWireMode.nullable().optional(),
  /** PA-246: Server-minted id so a client metric event can correlate with this completion request. */
  requestId: z.string().nullable().optional(),
  /** PA-246: Model row id (`planner_models.id`) that handled the request, or null when skipped/failed. */
  modelId: z.string().nullable().optional(),
  /** PA-247: Authoritative context level enforced by the server (also syncs stale tabs). */
  contextLevel: AutocompleteContextLevel.optional(),
});
export type PromptCompletionResponse = z.infer<typeof PromptCompletionResponse>;
