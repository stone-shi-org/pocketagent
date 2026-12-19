import { z } from 'zod';

/**
 * PA-319 (Epic PA-315, Phase 3): Opt-in LLM cleanup schemas and privacy mode
 * resolution for Notes voice dictation (`POST /api/notes/vaults/:id/dictation/cleanup`).
 *
 * Privacy invariants:
 * - Global default is `'off'` so local STT never silently sends private notes to an LLM.
 * - Per-vault override supports `'inherit' | 'off' | 'on-stop' | 'live'`.
 * - Vault `'off'` is a strict lockdown: neither automatic cleanup nor explicit
 *   one-off "Clean up" may send text from that vault to an LLM.
 * - When global is `'off'` and vault is `'inherit'`, automatic cleanup is refused;
 *   only an explicit one-off user invocation (`manual: true`) is permitted.
 * - Dictated text, surrounding context, and cleaned output are never logged or persisted.
 */

export const NoteDictationCleanupMode = z.enum(['off', 'on-stop', 'live']);
export type NoteDictationCleanupMode = z.infer<typeof NoteDictationCleanupMode>;
export const DEFAULT_NOTE_DICTATION_CLEANUP_MODE: NoteDictationCleanupMode = 'off';

export const VaultNoteDictationCleanupOverride = z.enum(['inherit', 'off', 'on-stop', 'live']);
export type VaultNoteDictationCleanupOverride = z.infer<typeof VaultNoteDictationCleanupOverride>;
export const DEFAULT_VAULT_NOTE_DICTATION_CLEANUP_OVERRIDE: VaultNoteDictationCleanupOverride =
  'inherit';

/**
 * Resolves the effective automatic dictation cleanup mode for a vault:
 * - Vault `'off'` always forces `'off'` (hard lockdown).
 * - Vault `'on-stop'` or `'live'` explicitly opts that vault into that mode.
 * - Vault `'inherit'` (or absent) follows the global host setting (default `'off'`).
 */
export function resolveEffectiveNoteDictationCleanupMode(
  globalMode: NoteDictationCleanupMode | null | undefined,
  vaultOverride?: VaultNoteDictationCleanupOverride | null,
): NoteDictationCleanupMode {
  if (vaultOverride === 'off') return 'off';
  if (vaultOverride === 'on-stop' || vaultOverride === 'live') return vaultOverride;
  if (globalMode === 'on-stop' || globalMode === 'live') return globalMode;
  return DEFAULT_NOTE_DICTATION_CLEANUP_MODE;
}

/**
 * Returns true when a vault permits explicit one-off ("Clean up") or quick
 * dictation-bar override calls — false ONLY when the vault explicitly locks
 * cleanup to `'off'`.
 */
export function isVaultDictationCleanupAllowed(
  vaultOverride?: VaultNoteDictationCleanupOverride | null,
): boolean {
  return vaultOverride !== 'off';
}

/** Max characters accepted per cleanup request (client chunks sessions > 4,000 chars). */
export const NOTE_DICTATION_CLEANUP_MAX_TEXT_CHARS = 4_500;
/** Recommended client chunk budget when splitting long dictation sessions. */
export const NOTE_DICTATION_CLEANUP_CHUNK_CHARS = 4_000;
/** Max preceding context characters forwarded for jargon/seam disambiguation. */
export const NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS = 400;
export const NOTE_DICTATION_CLEANUP_MAX_TITLE_CHARS = 200;
export const NOTE_DICTATION_CLEANUP_MAX_HEADING_CHARS = 200;
export const NOTE_DICTATION_CLEANUP_MAX_TERMS = 40;
export const NOTE_DICTATION_CLEANUP_MAX_TERM_CHARS = 80;
export const NOTE_DICTATION_CLEANUP_MAX_LANGUAGE_CHARS = 35;
export const NOTE_DICTATION_CLEANUP_MAX_REL_PATH_CHARS = 1_024;

export const NoteDictationCleanupTrigger = z.enum(['on-stop', 'live', 'manual']);
export type NoteDictationCleanupTrigger = z.infer<typeof NoteDictationCleanupTrigger>;

export const NoteDictationCleanupContext = z.object({
  noteTitle: z.string().max(NOTE_DICTATION_CLEANUP_MAX_TITLE_CHARS).nullable().optional(),
  activeHeading: z.string().max(NOTE_DICTATION_CLEANUP_MAX_HEADING_CHARS).nullable().optional(),
  precedingText: z.string().max(NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS).nullable().optional(),
  /** Local note titles, wikilinks, and domain terms for spelling/jargon disambiguation. */
  localTerms: z
    .array(z.string().max(NOTE_DICTATION_CLEANUP_MAX_TERM_CHARS))
    .max(NOTE_DICTATION_CLEANUP_MAX_TERMS)
    .optional(),
});
export type NoteDictationCleanupContext = z.infer<typeof NoteDictationCleanupContext>;

export const NoteDictationCleanupRequest = z.object({
  /** Raw dictated text span to clean up (leading/trailing boundary whitespace preserved). */
  text: z
    .string()
    .min(1)
    .max(NOTE_DICTATION_CLEANUP_MAX_TEXT_CHARS)
    .refine((value) => value.trim().length > 0, {
      message: 'Dictated text cannot be empty.',
    }),
  /** Optional vault-relative path of the active note (containment-validated if provided). */
  relPath: z.string().trim().min(1).max(NOTE_DICTATION_CLEANUP_MAX_REL_PATH_CHARS).optional(),
  /** Trigger mode that initiated this cleanup (`'on-stop' | 'live' | 'manual'`). */
  mode: NoteDictationCleanupTrigger.optional(),
  /** Explicit one-off user invocation ("Clean up" button / dictation bar override when effective mode is `'off'`). */
  manual: z.boolean().optional(),
  /** Optional language hint (ISO-639-1 / BCP-47 tag, or empty for auto). */
  language: z.string().max(NOTE_DICTATION_CLEANUP_MAX_LANGUAGE_CHARS).nullable().optional(),
  /** Whether the STT model natively emits punctuation (`false` for e.g. `realtime_eou_120m-v1`). */
  sttHasPunctuation: z.boolean().nullable().optional(),
  /** Optional bounded surrounding context for disambiguation only. */
  context: NoteDictationCleanupContext.nullable().optional(),
});
export type NoteDictationCleanupRequest = z.infer<typeof NoteDictationCleanupRequest>;

export const NoteDictationCleanupSkippedReason = z.enum([
  'empty',
  'conversational_reply',
  'refusal',
  'nonce_echo',
  'length_ratio',
  'model_error',
  'aborted',
]);
export type NoteDictationCleanupSkippedReason = z.infer<typeof NoteDictationCleanupSkippedReason>;

export const NoteDictationCleanupResponse = z.object({
  /** Cleaned text, or exact unchanged input `text` when `skippedReason` is present. */
  cleanedText: z.string(),
  /** True when `cleanedText` differs from the input `text` and passed all guardrails. */
  changed: z.boolean(),
  /** Reason the model output was rejected and fell back to raw STT text, or null when accepted. */
  skippedReason: NoteDictationCleanupSkippedReason.nullable().optional(),
  /** Model label/id that answered, or null when unavailable/failed. */
  model: z.string().nullable().optional(),
  /** Measured upstream latency in milliseconds. */
  latencyMs: z.number().int().nonnegative().nullable().optional(),
});
export type NoteDictationCleanupResponse = z.infer<typeof NoteDictationCleanupResponse>;
