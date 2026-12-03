import { z } from 'zod';
import { VoiceAudioUpload } from './voice-audio.js';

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

/** PA-217: Page Watch preset validation limits (shared across server & web UI). */
export const PAGE_WATCH_PRESET_MAX_NAME_CHARS = 80;
export const PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS = 400;
export const PAGE_WATCH_PRESET_MIN_SECTION_CHARS = 10;
export const PAGE_WATCH_PRESET_MAX_SECTION_CHARS = 8_000;
export const PAGE_WATCH_PRESET_MAX_BODY_CHARS = 20_000;
export const PAGE_WATCH_PRESET_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * PA-214 / PA-216: exact sentinel returned by single-call speech mode when an
 * utterance contains banter/acknowledgement/non-question and should produce no
 * chat turn.
 */
export const PAGE_WATCH_NO_QUESTION_SENTINEL = 'NO_QUESTION';

export const PageDeltaSource = z.enum(['dom', 'tab-audio', 'mic']);
export type PageDeltaSource = z.infer<typeof PageDeltaSource>;

/** PA-216: speaker role tag for speech deltas (`tab-audio` -> other, `mic` -> user). */
export const PageWatchSpeaker = z.enum(['other', 'user']);
export type PageWatchSpeaker = z.infer<typeof PageWatchSpeaker>;

export const PageWatchSpeechMode = z.enum(['single-call', 'two-stage']);
export type PageWatchSpeechMode = z.infer<typeof PageWatchSpeechMode>;

export const PageBlock = z.object({
  key: z.string().min(1).max(256),
  tag: z.string().min(1).max(32),
  text: z.string().max(16_384),
});
export type PageBlock = z.infer<typeof PageBlock>;

export const PageDelta = z.object({
  source: PageDeltaSource,
  speaker: PageWatchSpeaker.optional(),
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
      /** PA-217: safe structural descriptor (tag + id/class) when watching a picked region subtree. */
      regionLabel: z.string().max(128).optional(),
    })
    .optional(),
});
export type PageDelta = z.infer<typeof PageDelta>;

export const TabAudioLatencySample = z.object({
  utteranceSeq: z.number().int().nonnegative(),
  source: z.enum(['tab-audio', 'mic']).optional(),
  speaker: PageWatchSpeaker.optional(),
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
  speechMode: PageWatchSpeechMode.default('single-call'),
});
export type PageWatchPresetSummary = z.infer<typeof PageWatchPresetSummary>;

/** PA-217: full editable preset detail returned to Settings -> Page Watch. */
export const PageWatchPresetDetail = PageWatchPresetSummary.extend({
  extractionPrompt: z.string(),
  answerPrompt: z.string(),
  builtIn: z.boolean(),
  source: z.string(),
});
export type PageWatchPresetDetail = z.infer<typeof PageWatchPresetDetail>;

export const PageWatchPresetListResponse = z.object({
  presets: z.array(PageWatchPresetDetail),
});
export type PageWatchPresetListResponse = z.infer<typeof PageWatchPresetListResponse>;

export const CreatePageWatchPresetRequest = z.object({
  slug: z.string().trim().max(64).optional(),
  name: z.string().trim().min(1).max(PAGE_WATCH_PRESET_MAX_NAME_CHARS),
  description: z.string().trim().min(1).max(PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS),
  speechMode: PageWatchSpeechMode.default('single-call'),
  extractionPrompt: z.string().trim().min(PAGE_WATCH_PRESET_MIN_SECTION_CHARS).max(PAGE_WATCH_PRESET_MAX_SECTION_CHARS),
  answerPrompt: z.string().trim().min(PAGE_WATCH_PRESET_MIN_SECTION_CHARS).max(PAGE_WATCH_PRESET_MAX_SECTION_CHARS),
});
export type CreatePageWatchPresetRequest = z.infer<typeof CreatePageWatchPresetRequest>;

export const UpdatePageWatchPresetRequest = z.object({
  name: z.string().trim().min(1).max(PAGE_WATCH_PRESET_MAX_NAME_CHARS),
  description: z.string().trim().min(1).max(PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS),
  speechMode: PageWatchSpeechMode.default('single-call'),
  extractionPrompt: z.string().trim().min(PAGE_WATCH_PRESET_MIN_SECTION_CHARS).max(PAGE_WATCH_PRESET_MAX_SECTION_CHARS),
  answerPrompt: z.string().trim().min(PAGE_WATCH_PRESET_MIN_SECTION_CHARS).max(PAGE_WATCH_PRESET_MAX_SECTION_CHARS),
});
export type UpdatePageWatchPresetRequest = z.infer<typeof UpdatePageWatchPresetRequest>;

export const PageWatchPresetResponse = z.object({
  preset: PageWatchPresetDetail,
});
export type PageWatchPresetResponse = z.infer<typeof PageWatchPresetResponse>;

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
  /** PA-217: all tab IDs that have fed deltas into this watch (integers only; zero page text in SQLite). */
  tabIds: z.array(z.number().int().nonnegative()).default([]),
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
  voiceEnabled: z.boolean().default(false),
});
export type PageWatchConfigResponse = z.infer<typeof PageWatchConfigResponse>;

export const CreatePageWatchRequest = z.object({
  agentId: z.string().min(1).max(128).optional(),
  preset: z.string().min(1).max(128).optional(),
  tabId: z.number().int().nonnegative().optional(),
  url: z.string().max(4096).optional(),
  modelId: z.string().min(1).max(200).optional(),
  extractionModelId: z.string().min(1).max(200).optional(),
  speechMode: PageWatchSpeechMode.optional(),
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

export const PageWatchQuestionState = z.enum(['active', 'pinned', 'dismissed']);
export type PageWatchQuestionState = z.infer<typeof PageWatchQuestionState>;

export const PageWatchQuestionSource = z.enum(['dom', 'tab-audio', 'mic', 'manual']);
export type PageWatchQuestionSource = z.infer<typeof PageWatchQuestionSource>;

/** PA-217: live tracked question entry returned to the extension side panel for pin/dismiss. */
export const PageWatchTrackedQuestion = z.object({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(4000),
  source: PageWatchQuestionSource,
  tabId: z.number().int().nonnegative().nullable(),
  tabLabel: z.string().max(256).nullable(),
  state: PageWatchQuestionState,
  pinned: z.boolean(),
  dismissed: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type PageWatchTrackedQuestion = z.infer<typeof PageWatchTrackedQuestion>;

export const PageWatchQuestionListResponse = z.object({
  watchId: z.string(),
  questions: z.array(PageWatchTrackedQuestion),
  dismissedCount: z.number().int().nonnegative(),
});
export type PageWatchQuestionListResponse = z.infer<typeof PageWatchQuestionListResponse>;

/** PA-217: "Answer this" manual question from selected text (bypasses Stage-1 extraction). */
export const ManualPageWatchQuestionRequest = z.object({
  text: z.string().trim().min(1).max(4000),
  tabId: z.number().int().nonnegative().optional(),
  url: z.string().max(4096).optional(),
  title: z.string().max(512).optional(),
});
export type ManualPageWatchQuestionRequest = z.infer<typeof ManualPageWatchQuestionRequest>;

export const ManualPageWatchQuestionResponse = z.object({
  ok: z.literal(true),
  watchId: z.string(),
  chatId: z.string(),
  question: PageWatchTrackedQuestion,
});
export type ManualPageWatchQuestionResponse = z.infer<typeof ManualPageWatchQuestionResponse>;

export const PinPageWatchQuestionRequest = z.object({
  pinned: z.boolean().default(true),
});
export type PinPageWatchQuestionRequest = z.infer<typeof PinPageWatchQuestionRequest>;

export const PageWatchQuestionActionResponse = z.object({
  ok: z.literal(true),
  watchId: z.string(),
  questionId: z.string(),
  state: PageWatchQuestionState,
  pinned: z.boolean(),
  dismissed: z.boolean(),
});
export type PageWatchQuestionActionResponse = z.infer<typeof PageWatchQuestionActionResponse>;

export const PostPageWatchDeltaResponse = z.object({
  ok: z.literal(true),
  watchId: z.string(),
  chatId: z.string(),
  baseline: z.boolean(),
  extractedCount: z.number().int().nonnegative(),
  dispatchedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  dismissedDedupCount: z.number().int().nonnegative().optional(),
  questions: z.array(ExtractedPageQuestion),
  trackedQuestions: z.array(PageWatchTrackedQuestion).optional(),
  mode: PageWatchSpeechMode.optional(),
});
export type PostPageWatchDeltaResponse = z.infer<typeof PostPageWatchDeltaResponse>;

/**
 * PA-216: speech utterance uploaded from the extension offscreen document to
 * `POST /api/page-watch/:id/audio`. Audio bytes are transcribed in memory via
 * `live-stt` and immediately discarded — never stored or logged.
 */
export const PageWatchAudioUploadRequest = z.object({
  audio: VoiceAudioUpload,
  source: z.enum(['tab-audio', 'mic']).default('tab-audio'),
  speaker: PageWatchSpeaker.optional(),
  tabId: z.number().int().nonnegative().default(0),
  url: z.string().max(4096).default(''),
  title: z.string().max(512).optional(),
  seq: z.number().int().nonnegative().default(0),
  capturedAt: z.number().int().nonnegative().optional(),
  voicedMs: z.number().nonnegative().optional(),
  /** Default true: ingest passing transcripts directly as a `page_delta` in the same round-trip. */
  ingest: z.boolean().optional(),
});
export type PageWatchAudioUploadRequest = z.infer<typeof PageWatchAudioUploadRequest>;

export const PageWatchAudioUploadResponse = z.object({
  ok: z.literal(true),
  watchId: z.string(),
  source: z.enum(['tab-audio', 'mic']),
  speaker: PageWatchSpeaker,
  verdict: z.enum(['send', 'review', 'drop']),
  reason: z.string(),
  ingested: z.boolean(),
  transcribeMs: z.number().nonnegative(),
  delta: PostPageWatchDeltaResponse.optional(),
});
export type PageWatchAudioUploadResponse = z.infer<typeof PageWatchAudioUploadResponse>;
