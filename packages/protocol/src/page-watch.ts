import { z } from 'zod';

/**
 * PA-214 (Page Watch Phase 0): wire schemas shared between the MV3 extension
 * (`apps/extension`) and future server routes (`apps/server`).
 *
 * Page text and speech transcripts are always untrusted input — these schemas
 * bound shapes and sizes only; sanitization and nonce fencing happen server-side.
 */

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
  added: z.array(PageBlock).default([]),
  updated: z.array(PageBlock).default([]),
  removedKeys: z.array(z.string().min(1).max(256)).default([]),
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
