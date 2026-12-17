import { z } from 'zod';
import { VoiceAudioUpload } from './voice-audio.js';

/**
 * Browser Context & Audio Bridge (formerly Page Watch): wire schemas shared
 * between the MV3 extension (`apps/extension`), backend (`apps/server`), and
 * web UI (`apps/web`).
 *
 * CoderPad source files, program/terminal outputs, AI Assist messages, and
 * speech transcripts are always untrusted input — these schemas bound shapes
 * and sizes only; sanitization and cryptographic nonce fencing happen
 * server-side.
 */

/** Prefix distinguishing extension bearer tokens from `pah_` / `pam_` / `pan_`. */
export const PAGE_WATCH_TOKEN_SCHEME_PREFIX = 'pax_';

/** Clear display prefix stored alongside `sha256(token)` so Settings can identify a token without revealing it. */
export const PAGE_WATCH_TOKEN_PREFIX_LENGTH = PAGE_WATCH_TOKEN_SCHEME_PREFIX.length + 8;

// ---- Shared legacy/historical transcript types (kept for existing transcripts) ----

export const PageDeltaSource = z.enum(['dom', 'tab-audio', 'mic']);
export type PageDeltaSource = z.infer<typeof PageDeltaSource>;

/** Speaker role tag for speech transcripts (`tab-audio` -> other, `mic` -> user). */
export const PageWatchSpeaker = z.enum(['other', 'user']);
export type PageWatchSpeaker = z.infer<typeof PageWatchSpeaker>;

export const PageBlock = z.object({
  key: z.string().min(1).max(256),
  tag: z.string().min(1).max(32),
  text: z.string().max(16_384),
});
export type PageBlock = z.infer<typeof PageBlock>;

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

// ---- CoderPad.io live context capture ---------------------------------------

export const MAX_CODERPAD_FILE_BYTES = 400 * 1024;
export const MAX_CODERPAD_FILES_PER_SYNC = 40;
export const MAX_CODERPAD_OUTPUT_CHARS = 24_000;
export const MAX_CODERPAD_AI_MESSAGES_PER_SYNC = 40;
export const MAX_CODERPAD_PROJECT_FILES = 200;

export const CoderPadSyncFile = z.object({
  path: z.string().min(1).max(300),
  content: z.string().max(MAX_CODERPAD_FILE_BYTES),
});
export type CoderPadSyncFile = z.infer<typeof CoderPadSyncFile>;

export const CoderPadSyncProgramOutput = z.object({
  text: z.string().max(MAX_CODERPAD_OUTPUT_CHARS),
  hash: z.string().min(1).max(128),
  target: z.string().max(120).optional(),
});
export type CoderPadSyncProgramOutput = z.infer<typeof CoderPadSyncProgramOutput>;

export const CoderPadSyncTerminalOutput = z.object({
  text: z.string().max(MAX_CODERPAD_OUTPUT_CHARS),
  hash: z.string().min(1).max(128),
});
export type CoderPadSyncTerminalOutput = z.infer<typeof CoderPadSyncTerminalOutput>;

export const CoderPadSyncAiMessage = z.object({
  id: z.string().min(1).max(128),
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(12_000),
  mode: z.string().max(40).optional(),
});
export type CoderPadSyncAiMessage = z.infer<typeof CoderPadSyncAiMessage>;

export const CoderPadCursor = z.object({
  path: z.string().max(300),
  line: z.number().int().min(1).max(100_000),
  col: z.number().int().min(1).max(10_000).optional(),
});
export type CoderPadCursor = z.infer<typeof CoderPadCursor>;

export const CoderPadSyncPayload = z.object({
  pad_url: z.string().max(500).optional(),
  active_file: z.string().max(300).optional(),
  open_tabs: z.array(z.string().max(300)).max(40).optional(),
  project_files: z.array(z.string().max(300)).max(MAX_CODERPAD_PROJECT_FILES).optional(),
  files: z.array(CoderPadSyncFile).max(MAX_CODERPAD_FILES_PER_SYNC).optional(),
  program_output: CoderPadSyncProgramOutput.optional(),
  terminal_output: CoderPadSyncTerminalOutput.optional(),
  ai_messages: z.array(CoderPadSyncAiMessage).max(MAX_CODERPAD_AI_MESSAGES_PER_SYNC).optional(),
  activity_at_ms: z.number().finite().nonnegative().optional(),
  cursor: CoderPadCursor.optional(),
});
export type CoderPadSyncPayload = z.infer<typeof CoderPadSyncPayload>;

export const CoderPadStatusSummary = z.object({
  connected: z.boolean(),
  padKey: z.string(),
  padUrl: z.string().nullable(),
  activeFile: z.string().nullable(),
  filesCount: z.number().int().nonnegative(),
  projectFilesCount: z.number().int().nonnegative(),
  unopenedFilesCount: z.number().int().nonnegative(),
  hasProgramOutput: z.boolean(),
  hasTerminalOutput: z.boolean(),
  updatedAt: z.number().int(),
  totalSyncs: z.number().int().nonnegative(),
});
export type CoderPadStatusSummary = z.infer<typeof CoderPadStatusSummary>;

export const CoderPadSyncResponse = z.object({
  ok: z.literal(true),
  padKey: z.string(),
  lastSyncAt: z.number().int(),
  activeFile: z.string().nullable(),
  syncedFilesCount: z.number().int().nonnegative(),
  projectFilesCount: z.number().int().nonnegative(),
  changedFiles: z.array(z.string()),
  totalSyncs: z.number().int().nonnegative(),
  /** True when the server had no files cached yet for this pad (e.g. after server restart), signaling the extension to send a full file snapshot. */
  needsFullSync: z.boolean().optional(),
});
export type CoderPadSyncResponse = z.infer<typeof CoderPadSyncResponse>;

// ---- Live audio transcript & detected questions -----------------------------

export const ExtractedPageQuestion = z.object({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(4000),
  sourceRefs: z.array(z.string().max(256)).max(32).default([]),
  confidence: z.number().min(0).max(1),
});
export type ExtractedPageQuestion = z.infer<typeof ExtractedPageQuestion>;

export const DetectedBrowserQuestion = z.object({
  id: z.string().min(1).max(128),
  text: z.string().min(1).max(4000),
  source: z.enum(['tab-audio', 'mic']),
  speaker: PageWatchSpeaker,
  tabId: z.number().int().nonnegative().nullable(),
  tabLabel: z.string().max(256).nullable(),
  createdAt: z.number().int(),
});
export type DetectedBrowserQuestion = z.infer<typeof DetectedBrowserQuestion>;

export const BrowserContextQuestionListResponse = z.object({
  questions: z.array(DetectedBrowserQuestion),
  dismissedCount: z.number().int().nonnegative(),
});
export type BrowserContextQuestionListResponse = z.infer<typeof BrowserContextQuestionListResponse>;

export const BrowserContextAudioStatus = z.object({
  voiceEnabled: z.boolean(),
  utteranceCount: z.number().int().nonnegative(),
  lastUtteranceAt: z.number().int().nullable(),
});
export type BrowserContextAudioStatus = z.infer<typeof BrowserContextAudioStatus>;

export const BrowserContextStatusResponse = z.object({
  pairedCount: z.number().int().nonnegative(),
  coderpad: CoderPadStatusSummary.nullable(),
  audio: BrowserContextAudioStatus,
  questions: z.array(DetectedBrowserQuestion),
});
export type BrowserContextStatusResponse = z.infer<typeof BrowserContextStatusResponse>;

export const BrowserContextConfigResponse = z.object({
  voiceEnabled: z.boolean().default(false),
  coderpad: CoderPadStatusSummary.nullable().default(null),
  questions: z.array(DetectedBrowserQuestion).default([]),
});
export type BrowserContextConfigResponse = z.infer<typeof BrowserContextConfigResponse>;

/**
 * Speech utterance uploaded from the extension offscreen document to
 * `POST /api/page-watch/audio`. Audio bytes are transcribed in memory via
 * `live-stt` and immediately discarded — never stored on disk or logged.
 */
export const BrowserContextAudioUploadRequest = z.object({
  audio: VoiceAudioUpload,
  source: z.enum(['tab-audio', 'mic']).default('tab-audio'),
  speaker: PageWatchSpeaker.optional(),
  tabId: z.number().int().nonnegative().default(0),
  url: z.string().max(4096).default(''),
  title: z.string().max(512).optional(),
  seq: z.number().int().nonnegative().default(0),
  capturedAt: z.number().int().nonnegative().optional(),
  voicedMs: z.number().nonnegative().optional(),
  /** Whether to run Stage-1 fast-model question detection on this utterance. */
  detectQuestions: z.boolean().optional(),
});
export type BrowserContextAudioUploadRequest = z.infer<typeof BrowserContextAudioUploadRequest>;

export const BrowserContextAudioUploadResponse = z.object({
  ok: z.literal(true),
  source: z.enum(['tab-audio', 'mic']),
  speaker: PageWatchSpeaker,
  verdict: z.enum(['send', 'review', 'drop']),
  reason: z.string(),
  ingested: z.boolean(),
  transcribeMs: z.number().nonnegative(),
  detectedQuestions: z.array(DetectedBrowserQuestion).default([]),
});
export type BrowserContextAudioUploadResponse = z.infer<typeof BrowserContextAudioUploadResponse>;

export const BrowserContextSseEvent = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('snapshot'),
    status: BrowserContextStatusResponse,
  }),
  z.object({
    kind: z.literal('coderpad_updated'),
    coderpad: CoderPadStatusSummary.nullable(),
  }),
  z.object({
    kind: z.literal('transcript_updated'),
    audio: BrowserContextAudioStatus,
  }),
  z.object({
    kind: z.literal('question_detected'),
    question: DetectedBrowserQuestion,
  }),
  z.object({
    kind: z.literal('question_dismissed'),
    questionId: z.string(),
  }),
  z.object({
    kind: z.literal('answer_requested'),
    question: DetectedBrowserQuestion,
  }),
  z.object({
    kind: z.literal('context_cleared'),
  }),
]);
export type BrowserContextSseEvent = z.infer<typeof BrowserContextSseEvent>;
