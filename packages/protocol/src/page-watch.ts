import { z } from 'zod';

/**
 * PA-214 / PA-215 (Page Watch): wire schemas shared between the MV3 extension
 * (`apps/extension`), backend (`apps/server`), and web UI (`apps/web`).
 *
 * Page text and speech transcripts are always untrusted input — these schemas
 * bound shapes and sizes only; sanitization and nonce fencing happen server-side.
 */

/** Prefix distinguishing Page Watch extension bearer tokens from `pah_` / `pam_`. */
export const PAGE_WATCH_TOKEN_SCHEME_PREFIX = 'pax_';

/** Clear display prefix stored alongside `sha256(token)` so Settings can identify a token without revealing it. */
export const PAGE_WATCH_TOKEN_PREFIX_LENGTH = PAGE_WATCH_TOKEN_SCHEME_PREFIX.length + 8;

/** Built-in Page Watch preset skill slugs. */
export const PAGE_WATCH_PRESET_INTERVIEW_SLUG = 'page-watch-interview-practice';
export const PAGE_WATCH_PRESET_GENERAL_QA_SLUG = 'page-watch-general-qa';

export const PageDeltaSource = z.enum(['dom', 'tab-audio', 'mic']);
export type PageDeltaSource = z.infer<typeof PageDeltaSource>;

export const PageBlock = z.object({
  key: z.string().min(1).max(256),
  tag: z.string().min(1).max(32),
  text: z.string().max(16_384),
});
export type PageBlock = z.infer<typeof PageBlock>;

export const PageDelta = z.object({
  source: PageDeltaSource,
  tabId: z.number().int().nonnegative(),
  url: z.string().max(4096),
  title: z.string().max(512).optional(),
  seq: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  /** True on initial snapshot or explicit "Re-baseline now" — records state without running question extraction. */
  baseline: z.boolean().optional(),
  added: z.array(PageBlock).max(500).default([]),
  updated: z.array(PageBlock).max(500).default([]),
  removedKeys: z.array(z.string().min(1).max(256)).max(1000).default([]),
  text: z.string().max(32_768).optional(),
  diagnostics: z
    .object({
      totalBlocks: z.number().int().nonnegative(),
      deltaBytes: z.number().int().nonnegative(),
      canvasDetected: z.boolean().optional(),
      virtualizedDetected: z.boolean().optional(),
      redactedCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type PageDelta = z.infer<typeof PageDelta>;

export const TabAudioLatencySample = z.object({
  utteranceSeq: z.number().int().nonnegative(),
  voicedMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  pcmBytes: z.number().int().nonnegative(),
  verdict: z.enum(['send', 'review', 'drop']),
  reason: z.string(),
  endOfSpeechToTranscriptMs: z.number().nonnegative(),
  transcriptToFirstTokenMs: z.number().nonnegative().optional(),
});
export type TabAudioLatencySample = z.infer<typeof TabAudioLatencySample>;

// ---- Extension pairing & `pax_` tokens --------------------------------------

export const PageWatchTokenSummary = z.object({
  id: z.string(),
  label: z.string(),
  tokenPrefix: z.string(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int().nullable(),
  lastSeenIp: z.string().nullable(),
});
export type PageWatchTokenSummary = z.infer<typeof PageWatchTokenSummary>;

export const PageWatchTokenListResponse = z.object({
  tokens: z.array(PageWatchTokenSummary),
  extensionId: z.string().nullable(),
});
export type PageWatchTokenListResponse = z.infer<typeof PageWatchTokenListResponse>;

export const CreatePageWatchPairingCodeRequest = z.object({
  label: z.string().trim().min(1).max(80),
});
export type CreatePageWatchPairingCodeRequest = z.infer<typeof CreatePageWatchPairingCodeRequest>;

export const CreatePageWatchPairingCodeResponse = z.object({
  code: z.string(),
  label: z.string(),
  expiresAt: z.number().int(),
});
export type CreatePageWatchPairingCodeResponse = z.infer<typeof CreatePageWatchPairingCodeResponse>;

export const ExchangePageWatchPairingCodeRequest = z.object({
  code: z.string().trim().min(4).max(32),
  label: z.string().trim().min(1).max(80).optional(),
});
export type ExchangePageWatchPairingCodeRequest = z.infer<typeof ExchangePageWatchPairingCodeRequest>;

export const ExchangePageWatchPairingCodeResponse = z.object({
  token: z.string().startsWith(PAGE_WATCH_TOKEN_SCHEME_PREFIX),
  client: PageWatchTokenSummary,
});
export type ExchangePageWatchPairingCodeResponse = z.infer<typeof ExchangePageWatchPairingCodeResponse>;

// ---- Page Watch sessions, presets, and extracted questions ------------------

export const PageWatchPresetSummary = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
});
export type PageWatchPresetSummary = z.infer<typeof PageWatchPresetSummary>;

export const PageWatchAgentSummary = z.object({
  id: z.string(),
  name: z.string(),
});
export type PageWatchAgentSummary = z.infer<typeof PageWatchAgentSummary>;

export const PageWatchStatus = z.enum(['active', 'stopped']);
export type PageWatchStatus = z.infer<typeof PageWatchStatus>;

export const PageWatchSessionSummary = z.object({
  id: z.string(),
  chatId: z.string(),
  workspaceId: z.string(),
  preset: z.string(),
  status: PageWatchStatus,
  tabId: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int(),
  lastDeltaAt: z.number().int().nullable(),
  stoppedAt: z.number().int().nullable(),
  deltaCount: z.number().int().nonnegative(),
  questionCount: z.number().int().nonnegative(),
});
export type PageWatchSessionSummary = z.infer<typeof PageWatchSessionSummary>;

export const PageWatchConfigResponse = z.object({
  agents: z.array(PageWatchAgentSummary),
  presets: z.array(PageWatchPresetSummary),
  activeWatches: z.array(PageWatchSessionSummary),
});
export type PageWatchConfigResponse = z.infer<typeof PageWatchConfigResponse>;

export const CreatePageWatchRequest = z.object({
  agentId: z.string().min(1).max(128).optional(),
  preset: z.string().min(1).max(128).optional(),
  tabId: z.number().int().nonnegative().optional(),
  url: z.string().max(4096).optional(),
  modelId: z.string().min(1).max(200).optional(),
  extractionModelId: z.string().min(1).max(200).optional(),
});
export type CreatePageWatchRequest = z.infer<typeof CreatePageWatchRequest>;

export const CreatePageWatchResponse = z.object({
  watch: PageWatchSessionSummary,
});
export type CreatePageWatchResponse = z.infer<typeof CreatePageWatchResponse>;

export const PageWatchListResponse = z.object({
  watches: z.array(PageWatchSessionSummary),
});
export type PageWatchListResponse = z.infer<typeof PageWatchListResponse>;

export const ExtractedPageQuestion = z.object({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(4000),
  sourceRefs: z.array(z.string().max(256)).max(32).default([]),
  confidence: z.number().min(0).max(1),
});
export type ExtractedPageQuestion = z.infer<typeof ExtractedPageQuestion>;

export const PostPageWatchDeltaResponse = z.object({
  ok: z.literal(true),
  watchId: z.string(),
  chatId: z.string(),
  baseline: z.boolean(),
  extractedCount: z.number().int().nonnegative(),
  dispatchedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  questions: z.array(ExtractedPageQuestion),
});
export type PostPageWatchDeltaResponse = z.infer<typeof PostPageWatchDeltaResponse>;
