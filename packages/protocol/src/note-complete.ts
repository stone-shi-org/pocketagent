import { z } from 'zod';
import {
  AutocompleteContextLevel,
  AutocompleteDevice,
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL,
  PromptCompletionWireMode,
} from './prompt-history.js';

/**
 * PA-311 (Epic PA-309, Phase 2): Opt-in, model-backed inline prose/Markdown
 * continuation schemas for `POST /api/notes/vaults/:id/complete`.
 *
 * Strictly isolated from `POST /api/complete`: prompt-bar autocomplete never
 * receives note content, and note autocomplete uses this dedicated route,
 * strictly bounded to the active note (no cross-vault context), OFF by default
 * globally, and overridable per vault.
 */

/**
 * Host-level opt-in mode for model-backed inline autocomplete inside Notes:
 * - `'off'` (default): zero note completion or warm-up requests on this host.
 * - `'manual'`: zero automatic requests; user invokes explicitly (e.g. `Alt+\`).
 * - `'auto'`: debounced continuation after a typing pause when Phase 1 local
 *   sources produced no ghost (plus explicit `Alt+\` trigger).
 */
export const NoteAutocompleteMode = z.enum(['off', 'manual', 'auto']);
export type NoteAutocompleteMode = z.infer<typeof NoteAutocompleteMode>;
export const DEFAULT_NOTE_AUTOCOMPLETE_MODE: NoteAutocompleteMode = 'off';

/**
 * PA-312: Default server-authoritative context level for model-backed inline
 * note autocomplete (`'basic'` = active note only; `'rich'` = active note plus
 * pinned same-vault cross-note context). Mirrors `DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL`.
 */
export const DEFAULT_NOTE_AUTOCOMPLETE_CONTEXT_LEVEL: AutocompleteContextLevel =
  DEFAULT_AUTOCOMPLETE_CONTEXT_LEVEL;

/**
 * Per-vault override for model-backed inline note autocomplete (mirrors the
 * per-vault privacy model of `DocWorkspaceIndexMode` on `doc_workspaces`):
 * - `'inherit'` (default): follow the host-level `NoteAutocompleteMode`.
 * - `'off'`: never send this vault's notes to a model, even when host is enabled.
 * - `'on'`: allow this vault to use the host's active mode (`'manual'` or `'auto'`)
 *   when the host setting is enabled; a host setting of `'off'` still disables all
 *   vaults as the host-level kill switch.
 */
export const VaultNoteAutocompleteOverride = z.enum(['inherit', 'off', 'on']);
export type VaultNoteAutocompleteOverride = z.infer<typeof VaultNoteAutocompleteOverride>;
export const DEFAULT_VAULT_NOTE_AUTOCOMPLETE_OVERRIDE: VaultNoteAutocompleteOverride = 'inherit';

/**
 * Resolves the effective note model-autocomplete mode for a vault.
 * Both the host-level mode and per-vault override can disable completion;
 * neither allows model requests while the other is `'off'`.
 */
export function resolveEffectiveNoteAutocompleteMode(
  globalMode: NoteAutocompleteMode | null | undefined,
  vaultOverride?: VaultNoteAutocompleteOverride | null,
): NoteAutocompleteMode {
  const hostMode: NoteAutocompleteMode =
    globalMode === 'manual' || globalMode === 'auto' ? globalMode : DEFAULT_NOTE_AUTOCOMPLETE_MODE;
  if (hostMode === 'off') return 'off';
  if (vaultOverride === 'off') return 'off';
  return hostMode;
}

export const NOTE_COMPLETE_MAX_REL_PATH_CHARS = 1_024;
export const NOTE_COMPLETE_MAX_PREFIX_CHARS = 8_000;
export const NOTE_COMPLETE_MAX_SUFFIX_CHARS = 1_000;
export const NOTE_COMPLETE_MAX_TITLE_CHARS = 240;
export const NOTE_COMPLETE_MAX_HEADINGS = 12;
export const NOTE_COMPLETE_MAX_HEADING_CHARS = 200;

/**
 * Request body for `POST /api/notes/vaults/:id/complete`.
 *
 * `prefix`, `suffix`, `title`, and `headings` are never written to server logs.
 */
export const NoteCompletionRequest = z.object({
  /** Vault-relative path of the active note (validated for containment & safety). */
  relPath: z.string().trim().min(1).max(NOTE_COMPLETE_MAX_REL_PATH_CHARS),
  /** Bounded cursor-relative tail of the active note immediately before the caret. */
  prefix: z.string().max(NOTE_COMPLETE_MAX_PREFIX_CHARS).default(''),
  /** Optional short text immediately after the caret so the model avoids repeating it. */
  suffix: z.string().max(NOTE_COMPLETE_MAX_SUFFIX_CHARS).optional(),
  /** Optional display title for the active note (e.g. filename stem). */
  title: z.string().max(NOTE_COMPLETE_MAX_TITLE_CHARS).optional(),
  /** Optional ancestor heading path at the cursor, shallowest to innermost. */
  headings: z
    .array(z.string().max(NOTE_COMPLETE_MAX_HEADING_CHARS))
    .max(NOTE_COMPLETE_MAX_HEADINGS)
    .optional(),
  /** Optional client form factor (`desktop` / `phone`). */
  device: AutocompleteDevice.optional(),
  /** Lightweight warm-up call (probes/caches wire mode & KV cache; returns empty completion). */
  warmup: z.boolean().optional(),
  /**
   * PA-312: Optional client hint accepted for backwards compatibility only.
   * Ignored server-side — the server's `noteAutocompleteContextLevel` setting
   * is strictly authoritative so clients can never escalate from `'basic'` to
   * `'rich'` without the operator's server-side opt-in.
   */
  contextLevel: AutocompleteContextLevel.optional(),
});
export type NoteCompletionRequest = z.infer<typeof NoteCompletionRequest>;

export const NoteCompletionResponse = z.object({
  /** Continuation suffix to insert at the cursor, or empty string when none applies. */
  completion: z.string(),
  /** Measured upstream latency in milliseconds, or null when skipped/failed. */
  latencyMs: z.number().int().nonnegative().nullable(),
  /** Upstream wire endpoint that answered, or null when skipped/failed. */
  wireMode: PromptCompletionWireMode.nullable().optional(),
  /** Server-minted id for optional metrics correlation. */
  requestId: z.string().nullable().optional(),
  /** Model row id (`planner_models.id`) that handled the request, or null when skipped/failed. */
  modelId: z.string().nullable().optional(),
  /** PA-312: Authoritative context level enforced by the server (`'basic' | 'rich'`). */
  contextLevel: AutocompleteContextLevel.optional(),
});
export type NoteCompletionResponse = z.infer<typeof NoteCompletionResponse>;
