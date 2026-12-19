import type {
  AutocompleteDevice,
  NoteCompletionRequest,
  NoteCompletionResponse,
} from '@pocketagent/protocol';
import {
  WARMUP_COOLDOWN_MS,
  resolveStillContinuingModelSuffix,
  type PendingModelCompletion,
} from '../agent/prompt-autocomplete.js';
import {
  extractOutlineHeadings,
  findActiveHeadingIndexByLine,
  type OutlineHeading,
} from './outline.js';

/**
 * PA-311 (Epic PA-309, Phase 2): Pure, CodeMirror-free async controller and
 * context-extraction helpers for opt-in model-backed inline note autocomplete.
 *
 * Mirrors `ModelCompletionController` (`prompt-autocomplete.ts`) for
 * cursor-relative note prefixes:
 * - Strictly at most one request in flight per editor (a completion aborts any
 *   lingering warm-up; keystrokes, cursor moves, blur, or unmount abort
 *   immediately via `AbortController`).
 * - Calmer default debounce (700 ms) than the prompt bar (300 ms).
 * - Minimum prefix requirement on the current line (supporting CJK /
 *   non-space-delimited scripts).
 * - Stale-response discard (out-of-order seq, aborted signal, different vault /
 *   note / line, or text that no longer continues the requested line prefix),
 *   while keeping a valid continuation alive if the user typed into it.
 * - Never sends requests to `POST /api/complete`; uses only the provided
 *   `completeNote` transport (`POST /api/notes/vaults/:id/complete`).
 */

/** Calmer typing pause before requesting a note model continuation (ms). */
export const NOTE_MODEL_COMPLETION_DEBOUNCE_MS = 700;
/** Minimum trimmed characters on the current line (after Markdown markers) for auto trigger. */
export const NOTE_MODEL_MIN_LINE_PREFIX_CHARS = 6;
/** Minimum trimmed code points for CJK / non-space-delimited lines on auto trigger. */
export const NOTE_MODEL_MIN_CJK_PREFIX_CHARS = 3;
/** Maximum characters of cursor-relative note prefix sent to the server. */
export const NOTE_MODEL_PREFIX_MAX_CHARS = 4_000;
/** Maximum characters of text immediately after the cursor sent to the server. */
export const NOTE_MODEL_SUFFIX_MAX_CHARS = 400;
/** Minimum cooldown between focus warm-up calls for the same note. */
export const NOTE_MODEL_WARMUP_COOLDOWN_MS = WARMUP_COOLDOWN_MS;
const NOTE_MODEL_MAX_HEADING_DEPTH = 8;

const NON_SPACE_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export interface NoteCursorSnapshot {
  vaultId: string;
  relPath: string;
  /** 1-based line number of the collapsed caret. */
  lineNumber: number;
  /** 0-based document offset of the collapsed caret. */
  pos: number;
  /** Raw text of the current line before `pos` (used as `baseText` for ghost matching). */
  linePrefix: string;
}

export interface NoteModelCompletionCandidate extends PendingModelCompletion {
  basePos: number;
}

export type CompleteNoteFn = (
  vaultId: string,
  body: NoteCompletionRequest,
  signal?: AbortSignal,
) => Promise<NoteCompletionResponse>;

/**
 * Returns true when `contentBeforeCursor` (already stripped of leading Markdown
 * list/blockquote/heading markers) meets the auto-trigger length threshold.
 */
export function hasSufficientNoteLinePrefix(contentBeforeCursor: string): boolean {
  const trimmed = contentBeforeCursor.trim();
  if (!trimmed) return false;
  if (NON_SPACE_SCRIPT_RE.test(trimmed)) {
    return Array.from(trimmed).length >= NOTE_MODEL_MIN_CJK_PREFIX_CHARS;
  }
  return trimmed.length >= NOTE_MODEL_MIN_LINE_PREFIX_CHARS;
}

function stripMarkdownExt(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  const base = trimmed.split('/').pop() ?? trimmed;
  return base.replace(/\.(?:md|markdown)$/i, '').trim();
}

function findFrontmatterBodyOffset(noteText: string): number {
  if (!noteText.startsWith('---') && !noteText.startsWith('\uFEFF---')) return 0;
  const lines = noteText.split('\n');
  if (lines.length < 2) return 0;
  if (!/^\uFEFF?---[ \t]*\r?$/.test(lines[0]!)) return 0;
  let offset = lines[0]!.length + 1;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    offset += line.length + (i < lines.length - 1 ? 1 : 0);
    if (/^(?:---|\.\.\.)[ \t]*\r?$/.test(line)) {
      return offset;
    }
  }
  return 0;
}

function computeLineNumberAt(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, text.length));
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export interface ExtractedNoteCompletionContext {
  prefix: string;
  suffix: string;
  title: string;
  headings: string[];
}

/**
 * Extracts bounded, active-note-only context around `pos`:
 * - `prefix`: tail before `pos` (up to `NOTE_MODEL_PREFIX_MAX_CHARS`, skipping
 *   leading YAML frontmatter when the cursor is past it).
 * - `suffix`: head immediately after `pos` (up to `NOTE_MODEL_SUFFIX_MAX_CHARS`).
 * - `title`: display stem of `noteName` or `notePath`.
 * - `headings`: ancestor heading chain at `lineNumber` (shallowest to innermost).
 */
export function extractNoteCompletionContext(opts: {
  noteText: string;
  pos: number;
  notePath: string;
  noteName?: string | null;
  lineNumber?: number;
}): ExtractedNoteCompletionContext {
  const clampedPos = Math.max(0, Math.min(opts.pos, opts.noteText.length));
  const fmEnd = findFrontmatterBodyOffset(opts.noteText);
  const bodyStart = fmEnd > 0 && fmEnd <= clampedPos ? fmEnd : 0;
  let prefixStart = Math.max(bodyStart, clampedPos - NOTE_MODEL_PREFIX_MAX_CHARS);
  if (prefixStart > bodyStart) {
    const code = opts.noteText.charCodeAt(prefixStart);
    if (code >= 0xdc00 && code <= 0xdfff && prefixStart + 1 < clampedPos) {
      prefixStart += 1;
    }
  }
  const prefix = opts.noteText.slice(prefixStart, clampedPos);

  let suffixEnd = Math.min(opts.noteText.length, clampedPos + NOTE_MODEL_SUFFIX_MAX_CHARS);
  if (suffixEnd > clampedPos && suffixEnd < opts.noteText.length) {
    const code = opts.noteText.charCodeAt(suffixEnd - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      suffixEnd -= 1;
    }
  }
  const suffix = opts.noteText.slice(clampedPos, suffixEnd);

  const title = stripMarkdownExt(opts.noteName ?? '') || stripMarkdownExt(opts.notePath);

  const lineNumber = opts.lineNumber ?? computeLineNumberAt(opts.noteText, clampedPos);
  const headings: string[] = [];
  if (opts.noteText.length <= 200_000) {
    const outline = extractOutlineHeadings(opts.noteText);
    const activeIdx = findActiveHeadingIndexByLine(outline, lineNumber);
    let cursor: number | null = activeIdx;
    while (cursor !== null && cursor >= 0 && headings.length < NOTE_MODEL_MAX_HEADING_DEPTH) {
      const h: OutlineHeading | undefined = outline[cursor];
      if (!h) break;
      if (h.text.trim()) headings.push(h.text.trim());
      cursor = h.parentIndex;
    }
    headings.reverse();
  }

  return { prefix, suffix, title, headings };
}

function sameCursor(a: NoteCursorSnapshot | null, b: NoteCursorSnapshot): boolean {
  return (
    a !== null &&
    a.vaultId === b.vaultId &&
    a.relPath === b.relPath &&
    a.lineNumber === b.lineNumber &&
    a.pos === b.pos &&
    a.linePrefix === b.linePrefix
  );
}

export interface ScheduleNoteCompletionOptions {
  cursor: NoteCursorSnapshot;
  debounceMs?: number;
  device?: AutocompleteDevice;
  buildContext: () => ExtractedNoteCompletionContext;
  completeNote: CompleteNoteFn;
  onResult: (candidate: NoteModelCompletionCandidate) => void;
}

export interface TriggerNoteWarmupOptions {
  vaultId: string;
  relPath: string;
  device?: AutocompleteDevice;
  buildContext: () => ExtractedNoteCompletionContext;
  completeNote: CompleteNoteFn;
}

export class NoteModelCompletionController {
  private abortController: AbortController | null = null;
  private requestKind: 'warmup' | 'completion' | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private lastWarmupAt = 0;
  private latestCursor: NoteCursorSnapshot | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  setLatestCursor(cursor: NoteCursorSnapshot | null): void {
    this.latestCursor = cursor;
  }

  get inFlightCount(): number {
    return this.abortController !== null ? 1 : 0;
  }

  get hasPendingTimer(): boolean {
    return this.timer !== null;
  }

  resetSession(): void {
    this.lastWarmupAt = 0;
    this.cancel({ includeWarmup: true });
  }

  cancel(opts?: { includeWarmup?: boolean }): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (
      this.abortController !== null &&
      (opts?.includeWarmup || this.requestKind !== 'warmup')
    ) {
      this.abortController.abort();
      this.abortController = null;
      this.requestKind = null;
    }
    this.seq += 1;
  }

  triggerWarmup(opts: TriggerNoteWarmupOptions): boolean {
    if (!opts.vaultId || !opts.relPath) return false;
    if (this.abortController !== null) return false;
    const nowMs = this.now();
    if (nowMs - this.lastWarmupAt < NOTE_MODEL_WARMUP_COOLDOWN_MS) return false;
    this.lastWarmupAt = nowMs;

    const ctx = opts.buildContext();
    const controller = new AbortController();
    this.abortController = controller;
    this.requestKind = 'warmup';
    const body: NoteCompletionRequest = {
      relPath: opts.relPath,
      prefix: ctx.prefix.slice(-512),
      ...(ctx.title ? { title: ctx.title } : {}),
      ...(ctx.headings.length > 0 ? { headings: ctx.headings } : {}),
      ...(opts.device !== undefined ? { device: opts.device } : {}),
      warmup: true,
    };
    void opts
      .completeNote(opts.vaultId, body, controller.signal)
      .catch(() => {
        // Warm-up failures are silent.
      })
      .finally(() => {
        if (this.abortController === controller) {
          this.abortController = null;
          this.requestKind = null;
        }
      });
    return true;
  }

  scheduleCompletion(opts: ScheduleNoteCompletionOptions): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const reqCursor = opts.cursor;
    const debounceMs = opts.debounceMs ?? NOTE_MODEL_COMPLETION_DEBOUNCE_MS;
    if (debounceMs <= 0) {
      this.dispatchCompletion(opts, reqCursor);
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!sameCursor(this.latestCursor, reqCursor)) return;
      this.dispatchCompletion(opts, reqCursor);
    }, debounceMs);
  }

  triggerManual(opts: Omit<ScheduleNoteCompletionOptions, 'debounceMs'>): void {
    this.setLatestCursor(opts.cursor);
    this.cancel({ includeWarmup: true });
    this.dispatchCompletion(opts, opts.cursor);
  }

  private dispatchCompletion(
    opts: Omit<ScheduleNoteCompletionOptions, 'debounceMs'>,
    reqCursor: NoteCursorSnapshot,
  ): void {
    // Guarantee strictly at most one request in flight (aborts any lingering warm-up too).
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
      this.requestKind = null;
    }
    const controller = new AbortController();
    this.abortController = controller;
    this.requestKind = 'completion';
    const reqSeq = ++this.seq;
    const ctx = opts.buildContext();
    const body: NoteCompletionRequest = {
      relPath: reqCursor.relPath,
      prefix: ctx.prefix,
      ...(ctx.suffix ? { suffix: ctx.suffix } : {}),
      ...(ctx.title ? { title: ctx.title } : {}),
      ...(ctx.headings.length > 0 ? { headings: ctx.headings } : {}),
      ...(opts.device !== undefined ? { device: opts.device } : {}),
    };

    void opts
      .completeNote(reqCursor.vaultId, body, controller.signal)
      .then((res) => {
        if (this.abortController === controller) {
          this.abortController = null;
          this.requestKind = null;
        }
        if (controller.signal.aborted) return;
        if (reqSeq !== this.seq) return;
        const completion = res?.completion ?? '';
        if (!completion) return;
        const latest = this.latestCursor;
        if (
          !latest ||
          latest.vaultId !== reqCursor.vaultId ||
          latest.relPath !== reqCursor.relPath ||
          latest.lineNumber !== reqCursor.lineNumber
        ) {
          return;
        }
        const candidate: NoteModelCompletionCandidate = {
          baseText: reqCursor.linePrefix,
          remainder: completion,
          basePos: reqCursor.pos,
          ...(res.requestId !== undefined ? { requestId: res.requestId } : {}),
          ...(res.modelId !== undefined ? { modelId: res.modelId } : {}),
          ...(res.wireMode !== undefined ? { wireMode: res.wireMode } : {}),
          ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
          ...(res.contextLevel !== undefined ? { contextLevel: res.contextLevel } : {}),
        };
        if (resolveStillContinuingModelSuffix(latest.linePrefix, candidate) === null) {
          return;
        }
        opts.onResult(candidate);
      })
      .catch(() => {
        if (this.abortController === controller) {
          this.abortController = null;
          this.requestKind = null;
        }
      });
  }
}
