import { z } from 'zod';
import { HubHostId } from './hub-registry.js';

/**
 * PA-320 / PA-321: Chat transcript search across coding agents (claude, agy,
 * codex, opencode, pi) and Pocket Agents (planner).
 *
 * Strictly separate from Notes Search (PA-196) and Document Workspaces
 * (PA-144). All tables are derived from existing structured transcripts; PTY /
 * shell sessions are never indexed.
 */

export const TranscriptSearchIndexMode = z.enum(['off', 'keyword', 'embeddings']);
export type TranscriptSearchIndexMode = z.infer<typeof TranscriptSearchIndexMode>;

/** Preset age-cap options (in days) exposed in Settings to bound embedding volume/cost. */
export const TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_OPTIONS = [30, 90, 180, 365] as const;
export const TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_MIN_DAYS = 1;
export const TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_MAX_DAYS = 3650;

export const TranscriptSearchEmbeddingMaxAgeDays = z
  .number()
  .int()
  .min(TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_MIN_DAYS)
  .max(TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_MAX_DAYS)
  .nullable();
export type TranscriptSearchEmbeddingMaxAgeDays = z.infer<typeof TranscriptSearchEmbeddingMaxAgeDays>;

export const TranscriptSourceKind = z.enum(['coding', 'planner']);
export type TranscriptSourceKind = z.infer<typeof TranscriptSourceKind>;

export const TranscriptSearchKindFilter = z.enum(['all', 'coding', 'planner']);
export type TranscriptSearchKindFilter = z.infer<typeof TranscriptSearchKindFilter>;

export const TranscriptSearchMatchType = z.enum(['keyword', 'semantic', 'hybrid']);
export type TranscriptSearchMatchType = z.infer<typeof TranscriptSearchMatchType>;

export const TranscriptSearchSort = z.enum(['relevance', 'recent']);
export type TranscriptSearchSort = z.infer<typeof TranscriptSearchSort>;

export const TranscriptSearchState = z.enum([
  'disabled',
  'indexing',
  'backfilling',
  'idle',
  'degraded',
]);
export type TranscriptSearchState = z.infer<typeof TranscriptSearchState>;

export const TranscriptSearchExecutionMode = z.enum([
  'disabled',
  'keyword',
  'hybrid',
  'degraded',
]);
export type TranscriptSearchExecutionMode = z.infer<typeof TranscriptSearchExecutionMode>;

export const TranscriptSearchBackfillStatus = z.object({
  pending: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  running: z.boolean(),
  lastError: z.string().nullable(),
});
export type TranscriptSearchBackfillStatus = z.infer<typeof TranscriptSearchBackfillStatus>;

export const TranscriptSearchStatus = z.object({
  mode: TranscriptSearchIndexMode,
  state: TranscriptSearchState,
  sourceCount: z.number().int().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
  embeddedCount: z.number().int().nonnegative(),
  pendingEmbeddings: z.number().int().nonnegative(),
  backfill: TranscriptSearchBackfillStatus,
  embeddingConfigured: z.boolean(),
  embeddingProviderLabel: z.string().nullable().optional(),
  embeddingBaseUrl: z.string().nullable(),
  embeddingModelId: z.string().nullable(),
  embeddingMaxAgeDays: TranscriptSearchEmbeddingMaxAgeDays.optional(),
  degradedError: z.string().nullable(),
});
export type TranscriptSearchStatus = z.infer<typeof TranscriptSearchStatus>;

export const TranscriptSearchRequest = z.object({
  query: z.string().trim().min(1).max(2000),
  kind: TranscriptSearchKindFilter.optional(),
  agents: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  cwd: z.string().trim().min(1).max(2048).optional(),
  plannerWorkspaceId: z.string().trim().min(1).max(200).optional(),
  dateFrom: z.number().int().nonnegative().optional(),
  dateTo: z.number().int().nonnegative().optional(),
  includeHidden: z.boolean().default(false),
  sort: TranscriptSearchSort.default('relevance'),
  groupByChat: z.boolean().default(true),
  limit: z.number().int().min(1).max(50).default(20),
});
export type TranscriptSearchRequest = z.infer<typeof TranscriptSearchRequest>;

export const TranscriptSearchHit = z.object({
  sourceKey: z.string(),
  kind: TranscriptSourceKind,
  agent: z.string(),
  agentDisplayName: z.string(),
  title: z.string(),
  sessionId: z.string().nullable(),
  conversationId: z.string().nullable(),
  plannerChatId: z.string().nullable(),
  plannerWorkspaceId: z.string().nullable(),
  plannerWorkspaceName: z.string().nullable(),
  cwd: z.string().nullable(),
  workspaceLabel: z.string().nullable(),
  gitBranch: z.string().nullable(),
  live: z.boolean(),
  turnIndex: z.number().int().nonnegative(),
  eventId: z.string().nullable(),
  turnAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
  /**
   * Clean excerpt around the best match, with matched query terms wrapped in
   * `<mark>…</mark>` markers (never raw HTML — clients should split on
   * `<mark>…</mark>` and render plain text nodes safely).
   */
  snippet: z.string(),
  toolSummary: z.string().nullable(),
  /** Relevance score normalized to `[0, 1]`. */
  score: z.number().min(0).max(1),
  matchType: TranscriptSearchMatchType,
  /** Count of additional matching chunks in the same chat when `groupByChat: true` (`0` otherwise). */
  additionalMatches: z.number().int().nonnegative(),
});
export type TranscriptSearchHit = z.infer<typeof TranscriptSearchHit>;

export const TranscriptSearchResponse = z.object({
  query: z.string(),
  mode: TranscriptSearchExecutionMode,
  degradedReason: z.string().nullable(),
  status: TranscriptSearchStatus,
  hits: z.array(TranscriptSearchHit),
});
export type TranscriptSearchResponse = z.infer<typeof TranscriptSearchResponse>;

export const TranscriptSearchReindexMode = z.enum([
  'incremental',
  'full',
  'backfill',
  'embeddings',
]);
export type TranscriptSearchReindexMode = z.infer<typeof TranscriptSearchReindexMode>;

export const TranscriptSearchReindexRequest = z.object({
  mode: TranscriptSearchReindexMode.default('incremental'),
});
export type TranscriptSearchReindexRequest = z.infer<typeof TranscriptSearchReindexRequest>;

export const TranscriptSearchReindexResponse = z.object({
  ok: z.literal(true),
  mode: TranscriptSearchReindexMode,
  status: TranscriptSearchStatus,
});
export type TranscriptSearchReindexResponse = z.infer<typeof TranscriptSearchReindexResponse>;

/**
 * PA-324 (Epic PA-320): Hub-level cross-machine chat transcript search DTOs,
 * shared between `apps/hub` (`POST /api/hub/transcripts/search` and Phase 5's
 * `fleet_search_transcripts`) and `apps/web` (`#/hub/chats`). Strictly
 * read-only and stateless — the Hub never persists transcripts or embeddings.
 */
export const HubTranscriptSearchRequest = TranscriptSearchRequest.extend({
  /** Optional subset of Hub host ids; omitted/empty searches every enabled host. */
  hosts: z.array(HubHostId).max(50).optional(),
});
export type HubTranscriptSearchRequest = z.infer<typeof HubTranscriptSearchRequest>;
export type HubTranscriptSearchRequestInput = z.input<typeof HubTranscriptSearchRequest>;

export const HubTranscriptSearchHit = TranscriptSearchHit.extend({
  /** Hub registry host id (e.g. `dev01`). */
  host: z.string(),
  /** Human-readable host label registered on the Hub. */
  hostLabel: z.string(),
  /**
   * Hub-origin deep link opening the matched chat on its host through the Hub
   * proxy with turn/event anchor params:
   * - Live/saved coding session: `/#/h/<hostId>/s/<sessionId>?turn=...&event=...`
   * - Disk-only Claude conversation: `/#/h/<hostId>/chat/<conversationId>?turn=...&event=...`
   * - Pocket Agent chat: `/#/h/<hostId>/planner/<chatId>?turn=...&event=...`
   */
  deepLink: z.string(),
});
export type HubTranscriptSearchHit = z.infer<typeof HubTranscriptSearchHit>;

export const HubTranscriptSearchUnsupportedHost = z.object({
  host: z.string(),
  label: z.string(),
  reason: z.string(),
});
export type HubTranscriptSearchUnsupportedHost = z.infer<
  typeof HubTranscriptSearchUnsupportedHost
>;

export const HubTranscriptSearchErrorHost = z.object({
  host: z.string(),
  label: z.string(),
  error: z.string(),
});
export type HubTranscriptSearchErrorHost = z.infer<typeof HubTranscriptSearchErrorHost>;

export const HubTranscriptSearchHostStatus = z.object({
  host: z.string(),
  label: z.string(),
  status: z.enum(['ok', 'unsupported', 'error']),
  hitCount: z.number().int().nonnegative(),
  searchMode: TranscriptSearchExecutionMode.optional(),
  reason: z.string().optional(),
});
export type HubTranscriptSearchHostStatus = z.infer<typeof HubTranscriptSearchHostStatus>;

export const HubTranscriptSearchResponse = z.object({
  query: z.string(),
  hits: z.array(HubTranscriptSearchHit),
  unsupported: z.array(HubTranscriptSearchUnsupportedHost),
  errors: z.array(HubTranscriptSearchErrorHost),
  hostsSearched: z.array(HubTranscriptSearchHostStatus),
});
export type HubTranscriptSearchResponse = z.infer<typeof HubTranscriptSearchResponse>;
