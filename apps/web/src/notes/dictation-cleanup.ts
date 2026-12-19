import {
  NOTE_DICTATION_CLEANUP_CHUNK_CHARS,
  NOTE_DICTATION_CLEANUP_MAX_HEADING_CHARS,
  NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS,
  NOTE_DICTATION_CLEANUP_MAX_TERMS,
  NOTE_DICTATION_CLEANUP_MAX_TERM_CHARS,
  NOTE_DICTATION_CLEANUP_MAX_TITLE_CHARS,
  type NoteDictationCleanupContext,
  type NoteDictationCleanupRequest,
  type NoteDictationCleanupResponse,
} from '@pocketagent/protocol';
import type {
  DictatedSpan,
  DictationCleanupApplyResult,
  DictationCleanupReplacementInput,
} from './cm-dictation.js';
import type { OutlineHeading } from './outline.js';

/**
 * PA-319 (Epic PA-315, Phase 3): Client-side LLM cleanup orchestrator for both
 * `'on-stop'` (plus manual one-off) and `'live'` rolling background modes.
 *
 * Pure and DOM-free so every chunking boundary, EOU/pause/size trigger,
 * serialized queue, mid-flight user-edit discard, single-transaction undo, and
 * unmount/note-switch abort is directly unit-testable.
 *
 * Epic PA-315 invariant: dictated text, context, and cleaned output remain
 * strictly in memory and are never logged or persisted to localStorage.
 */

/** Default silence pause before flushing a rolling `'live'` segment (2.5 s). */
export const LIVE_CLEANUP_PAUSE_MS = 2_500;
/** Default raw pending buffer size that triggers a `'live'` boundary flush (~240 chars). */
export const LIVE_CLEANUP_BUFFER_TRIGGER_CHARS = 240;
/** Hard upper bound for unpunctuated `'live'` speech before breaking on whitespace (~380 chars). */
export const LIVE_CLEANUP_HARD_MAX_CHARS = 380;

export interface CleanupChunkSlice {
  from: number;
  to: number;
  text: string;
}

function clampSurrogateSafe(text: string, maxLen: number): number {
  if (maxLen >= text.length) return text.length;
  if (maxLen <= 0) return 0;
  const code = text.charCodeAt(maxLen - 1);
  if (code >= 0xd800 && code <= 0xdbff && maxLen > 1) {
    return maxLen - 1;
  }
  return maxLen;
}

/**
 * Splits a dictated span into safe cleanup chunks of at most `maxChunkChars`
 * (~4,000 chars), preferring paragraph breaks, newlines, sentence boundaries,
 * and whitespace so long dictation sessions never fail payload size caps.
 */
export function splitSpanIntoCleanupChunks(
  span: Pick<DictatedSpan, 'from' | 'to'>,
  docText: string,
  maxChunkChars = NOTE_DICTATION_CLEANUP_CHUNK_CHARS,
): CleanupChunkSlice[] {
  const from = Math.max(0, Math.min(span.from, docText.length));
  const to = Math.max(from, Math.min(span.to, docText.length));
  if (to <= from) return [];

  const fullText = docText.slice(from, to);
  if (fullText.trim().length === 0) return [];
  if (fullText.length <= maxChunkChars) {
    return [{ from, to, text: fullText }];
  }

  const limit = Math.max(64, maxChunkChars);
  const chunks: CleanupChunkSlice[] = [];
  let cursor = 0;

  while (cursor < fullText.length) {
    const remaining = fullText.length - cursor;
    if (remaining <= limit) {
      const slice = fullText.slice(cursor);
      if (slice.trim().length > 0) {
        chunks.push({ from: from + cursor, to: from + cursor + slice.length, text: slice });
      }
      break;
    }

    const windowText = fullText.slice(cursor, cursor + limit);
    let cutLen = findBestChunkCut(windowText, limit);
    cutLen = clampSurrogateSafe(windowText, cutLen);
    if (cutLen <= 0) cutLen = clampSurrogateSafe(windowText, limit);

    const slice = fullText.slice(cursor, cursor + cutLen);
    if (slice.trim().length > 0) {
      chunks.push({ from: from + cursor, to: from + cursor + slice.length, text: slice });
    }
    cursor += cutLen;
  }

  return chunks;
}

function findBestChunkCut(windowText: string, limit: number): number {
  // 1. Paragraph break in the final 30% of the window.
  const minPara = Math.floor(limit * 0.7);
  const paraIdx = windowText.lastIndexOf('\n\n');
  if (paraIdx >= minPara) return paraIdx + 2;

  // 2. Single newline in the final 25%.
  const minLine = Math.floor(limit * 0.75);
  const lineIdx = windowText.lastIndexOf('\n');
  if (lineIdx >= minLine) return lineIdx + 1;

  // 3. Sentence boundary in the final 25%.
  const sentCut = findLastRegexBoundary(windowText, /[.!?。！？](?:\s+|$)/g, minLine);
  if (sentCut > 0) return sentCut;

  // 4. Whitespace boundary in the final 20%.
  const minSpace = Math.floor(limit * 0.8);
  const spaceCut = findLastRegexBoundary(windowText, /\s+/g, minSpace);
  if (spaceCut > 0) return spaceCut;

  return limit;
}

function findLastRegexBoundary(text: string, re: RegExp, minEndOffset: number): number {
  re.lastIndex = 0;
  let best = -1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (end >= minEndOffset && end <= text.length) {
      best = end;
    }
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return best;
}

/**
 * Selects the next natural segment from a pending raw `'live'` dictation span:
 * - When `forceAll` is true (EOU, pause timer, or Stop flush): flushes the full
 *   span (chunked at `NOTE_DICTATION_CLEANUP_CHUNK_CHARS` if very long).
 * - When `forceAll` is false (live buffer check): triggers once the pending raw
 *   buffer reaches `triggerChars` (~240 chars) at a sentence/clause/newline
 *   boundary, or breaks cleanly on whitespace once `hardMaxChars` (~380 chars)
 *   is reached for unpunctuated streaming models.
 */
export function selectLiveCleanupSlice(
  span: Pick<DictatedSpan, 'from' | 'to'>,
  docText: string,
  opts: {
    forceAll: boolean;
    triggerChars?: number;
    hardMaxChars?: number;
  },
): CleanupChunkSlice | null {
  const from = Math.max(0, Math.min(span.from, docText.length));
  const to = Math.max(from, Math.min(span.to, docText.length));
  if (to <= from) return null;

  const text = docText.slice(from, to);
  if (text.trim().length === 0) return null;

  if (opts.forceAll) {
    const chunks = splitSpanIntoCleanupChunks({ from, to }, docText);
    return chunks[0] ?? null;
  }

  const triggerChars = opts.triggerChars ?? LIVE_CLEANUP_BUFFER_TRIGGER_CHARS;
  const hardMaxChars = Math.max(triggerChars + 40, opts.hardMaxChars ?? LIVE_CLEANUP_HARD_MAX_CHARS);

  if (text.length < triggerChars) return null;

  const searchWindow = text.slice(0, Math.min(text.length, hardMaxChars));
  const minCut = Math.max(40, Math.floor(triggerChars * 0.55));

  // 1. Sentence boundary (. ! ? 。 ！ ？)
  const sentenceCut = findLastRegexBoundary(searchWindow, /[.!?。！？](?:\s+|$)/g, minCut);
  if (sentenceCut > 0) {
    const slice = text.slice(0, sentenceCut);
    if (slice.trim().length > 0) {
      return { from, to: from + sentenceCut, text: slice };
    }
  }

  // 2. Clause boundary (, ; : — – ， ； ：) or newline
  const clauseCut = findLastRegexBoundary(searchWindow, /(?:[,;:\-–—，；：](?:\s+|$)|\n+)/g, minCut);
  if (clauseCut > 0) {
    const slice = text.slice(0, clauseCut);
    if (slice.trim().length > 0) {
      return { from, to: from + clauseCut, text: slice };
    }
  }

  // 3. Unpunctuated speech exceeding hardMaxChars -> cut at last word boundary
  //    so live cleanup stays rolling even on `has_punctuation: false` models.
  if (text.length >= hardMaxChars) {
    const wsCut = findLastRegexBoundary(searchWindow, /\s+/g, minCut);
    const cutLen = wsCut > 0 ? wsCut : clampSurrogateSafe(searchWindow, triggerChars);
    const slice = text.slice(0, cutLen);
    if (slice.trim().length > 0) {
      return { from, to: from + cutLen, text: slice };
    }
  }

  return null;
}

function lineNumberAtOffset(docText: string, offset: number): number {
  let line = 1;
  const limit = Math.max(0, Math.min(offset, docText.length));
  for (let i = 0; i < limit; i++) {
    if (docText.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const WIKILINK_RE = /\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]+)?(?:\|([^\]\r\n]+))?\]\]/g;
const INLINE_TAG_RE = /(?:^|[\s(])#([A-Za-z0-9_/-]{2,40})\b/g;

/**
 * Extracts bounded surrounding context for dictation cleanup:
 * - Note title (filename stem)
 * - Nearest active heading above `spanFrom`
 * - Up to 400 chars immediately preceding `spanFrom`
 * - Up to 40 deduplicated local note/wikilink/tag/vault terms for domain spelling
 */
export function extractDictationCleanupContext(params: {
  docText: string;
  spanFrom: number;
  noteTitle: string;
  headings: readonly OutlineHeading[];
  precedingOverride?: string;
  vaultNoteNames?: readonly string[];
  vaultTags?: readonly string[];
}): NoteDictationCleanupContext {
  const { docText, spanFrom, noteTitle, headings } = params;
  const cleanTitle = noteTitle
    .replace(/\.md$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTE_DICTATION_CLEANUP_MAX_TITLE_CHARS);

  const lineNo = lineNumberAtOffset(docText, spanFrom);
  let activeHeading: string | null = null;
  for (let i = headings.length - 1; i >= 0; i--) {
    const h = headings[i]!;
    if (h.lineNumber <= lineNo) {
      activeHeading = h.text.trim().slice(0, NOTE_DICTATION_CLEANUP_MAX_HEADING_CHARS) || null;
      break;
    }
  }

  const rawPreceding =
    params.precedingOverride !== undefined
      ? params.precedingOverride
      : docText.slice(Math.max(0, spanFrom - NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS), spanFrom);
  const precedingText =
    rawPreceding.length > NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS
      ? rawPreceding.slice(rawPreceding.length - NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS)
      : rawPreceding;

  const seen = new Set<string>();
  const localTerms: string[] = [];
  const pushTerm = (raw: string | null | undefined): void => {
    if (localTerms.length >= NOTE_DICTATION_CLEANUP_MAX_TERMS || !raw) return;
    const term = raw.replace(/\s+/g, ' ').trim().slice(0, NOTE_DICTATION_CLEANUP_MAX_TERM_CHARS);
    if (term.length < 2) return;
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    localTerms.push(term);
  };

  // 1. Wikilinks and aliases in the active note (highest domain signal).
  WIKILINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIKILINK_RE.exec(docText)) !== null && localTerms.length < NOTE_DICTATION_CLEANUP_MAX_TERMS) {
    const target = match[1]?.split('/').pop()?.replace(/\.md$/i, '');
    pushTerm(target);
    if (match[2]) pushTerm(match[2]);
  }

  // 2. Inline tags in the active note.
  INLINE_TAG_RE.lastIndex = 0;
  while ((match = INLINE_TAG_RE.exec(docText)) !== null && localTerms.length < NOTE_DICTATION_CLEANUP_MAX_TERMS) {
    pushTerm(match[1]);
  }

  // 3. Vault note titles & tags (bounded).
  if (params.vaultNoteNames) {
    for (const name of params.vaultNoteNames) {
      if (localTerms.length >= NOTE_DICTATION_CLEANUP_MAX_TERMS) break;
      pushTerm(name.replace(/\.md$/i, ''));
    }
  }
  if (params.vaultTags) {
    for (const tag of params.vaultTags) {
      if (localTerms.length >= NOTE_DICTATION_CLEANUP_MAX_TERMS) break;
      pushTerm(tag.replace(/^#/, ''));
    }
  }

  return {
    ...(cleanTitle ? { noteTitle: cleanTitle } : {}),
    ...(activeHeading ? { activeHeading } : {}),
    ...(precedingText.trim().length > 0 ? { precedingText } : {}),
    ...(localTerms.length > 0 ? { localTerms } : {}),
  };
}

export interface DictationCleanupEditorBridge {
  getDocText: () => string;
  getUncleanedSpans: () => readonly DictatedSpan[];
  getPendingSpans: () => readonly DictatedSpan[];
  registerCleanupRanges: (
    ranges: readonly { token: string; from: number; to: number; expectedText: string }[],
  ) => void;
  unregisterCleanupRanges: (tokens: readonly string[]) => void;
  applyCleanupReplacements: (
    replacements: readonly DictationCleanupReplacementInput[],
  ) => DictationCleanupApplyResult;
  clearAllPendingMarks: () => void;
}

export type DictationCleanupApiFn = (
  vaultId: string,
  body: NoteDictationCleanupRequest,
  signal?: AbortSignal,
) => Promise<NoteDictationCleanupResponse>;

export interface NoteDictationCleanupControllerOptions {
  getContext: () => {
    vaultId: string;
    notePath: string | null;
    noteName: string;
    headings: readonly OutlineHeading[];
    language: string;
    sttHasPunctuation: boolean | null;
    vaultNoteNames?: readonly string[];
    vaultTags?: readonly string[];
    /** True when the user explicitly overrode cleanup mode in the dictation bar while host+vault default is `'off'`. */
    manualOverride?: boolean;
    getEditorBridge: () => DictationCleanupEditorBridge | null;
  };
  cleanupApi: DictationCleanupApiFn;
  pauseMs?: number;
  bufferTriggerChars?: number;
  hardMaxChars?: number;
  onBusyChange?: (cleaning: boolean) => void;
  onApplied?: (info: { appliedCount: number; mode: 'on-stop' | 'live' | 'manual' }) => void;
  onWarning?: (message: string) => void;
}

/**
 * Serialized, cancellable coordinator for `'on-stop'`, manual one-off, and
 * `'live'` rolling background dictation cleanup.
 */
export class NoteDictationCleanupController {
  private generation = 0;
  private tokenCounter = 0;
  private activeAbort: AbortController | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private liveRunning = false;
  private liveNeedsRecheck = false;
  private liveForceNext = false;
  private liveStopFlush = false;
  private liveDrainResolvers: Array<() => void> = [];
  private busy = false;

  constructor(private readonly opts: NoteDictationCleanupControllerOptions) {}

  isBusy(): boolean {
    return this.busy;
  }

  private setBusy(next: boolean): void {
    if (this.busy === next) return;
    this.busy = next;
    this.opts.onBusyChange?.(next);
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer !== null) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
  }

  private nextToken(prefix: string): string {
    this.tokenCounter += 1;
    return `${prefix}_${this.generation}_${this.tokenCounter}`;
  }

  /**
   * Cancels any in-flight cleanup request, clears timers, invalidates stale
   * callbacks, and clears pending visual marks. Safe to call on note switch,
   * vault switch, unmount, or before starting a fresh dictation session.
   */
  cancel(): void {
    this.generation += 1;
    this.clearPauseTimer();
    this.liveNeedsRecheck = false;
    this.liveForceNext = false;
    this.liveStopFlush = false;
    this.liveRunning = false;
    const abort = this.activeAbort;
    this.activeAbort = null;
    if (abort) {
      abort.abort();
    }
    this.opts.getContext().getEditorBridge()?.clearAllPendingMarks();
    this.setBusy(false);
    this.resolveLiveDrainWaiters();
  }

  private resolveLiveDrainWaiters(): void {
    const waiters = this.liveDrainResolvers.splice(0);
    for (const resolve of waiters) resolve();
  }

  // ---- Mode 'live' (rolling background cleanup) -----------------------------

  /**
   * Called in `'live'` mode whenever raw STT text (`delta` / `commit`) lands.
   * Resets the silence pause timer (2.5 s) and checks the pending buffer size
   * threshold (~240 chars at a sentence/clause boundary).
   */
  notifyLiveSpeechActivity(): void {
    const gen = this.generation;
    this.clearPauseTimer();
    const pauseMs = this.opts.pauseMs ?? LIVE_CLEANUP_PAUSE_MS;
    if (pauseMs > 0) {
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = null;
        if (this.generation !== gen) return;
        this.scheduleLivePass(true, false);
      }, pauseMs);
    }
    this.scheduleLivePass(false, false);
  }

  /**
   * Called in `'live'` mode when an EOU (end-of-utterance) marker arrives.
   * Flushes any pending raw segment immediately.
   */
  notifyLiveEou(): void {
    this.clearPauseTimer();
    this.scheduleLivePass(true, false);
  }

  /**
   * Called in `'live'` mode after STT `stop()` and `Final` flush complete.
   * Waits for the serialized queue to finish, flushes any remaining uncleaned
   * pending tail once, and clears all lingering pending marks.
   */
  async flushLiveOnStop(): Promise<void> {
    this.clearPauseTimer();
    const gen = this.generation;
    this.scheduleLivePass(true, true);
    if (this.liveRunning && this.generation === gen) {
      await new Promise<void>((resolve) => {
        this.liveDrainResolvers.push(resolve);
      });
    }
    if (this.generation === gen) {
      this.opts.getContext().getEditorBridge()?.clearAllPendingMarks();
    }
  }

  private scheduleLivePass(forceAll: boolean, isStopFlush: boolean): void {
    if (forceAll) this.liveForceNext = true;
    if (isStopFlush) this.liveStopFlush = true;
    if (this.liveRunning) {
      this.liveNeedsRecheck = true;
      return;
    }
    void this.drainLiveQueue();
  }

  private async drainLiveQueue(): Promise<void> {
    const gen = this.generation;
    this.liveRunning = true;
    try {
      while (this.generation === gen) {
        const forceAll = this.liveForceNext;
        const isStopFlush = this.liveStopFlush;
        this.liveForceNext = false;
        this.liveNeedsRecheck = false;

        const ctx = this.opts.getContext();
        const bridge = ctx.getEditorBridge();
        if (!bridge || !ctx.notePath) break;

        const pendingSpans = bridge.getPendingSpans();
        if (pendingSpans.length === 0) break;

        const docText = bridge.getDocText();
        let targetSlice: CleanupChunkSlice | null = null;
        for (const span of pendingSpans) {
          targetSlice = selectLiveCleanupSlice(span, docText, {
            forceAll: forceAll || isStopFlush,
            ...(this.opts.bufferTriggerChars !== undefined
              ? { triggerChars: this.opts.bufferTriggerChars }
              : {}),
            ...(this.opts.hardMaxChars !== undefined
              ? { hardMaxChars: this.opts.hardMaxChars }
              : {}),
          });
          if (targetSlice) break;
        }

        if (!targetSlice) {
          if (this.liveNeedsRecheck) continue;
          break;
        }

        const token = this.nextToken('live');
        bridge.registerCleanupRanges([
          {
            token,
            from: targetSlice.from,
            to: targetSlice.to,
            expectedText: targetSlice.text,
          },
        ]);

        const cleanupContext = extractDictationCleanupContext({
          docText,
          spanFrom: targetSlice.from,
          noteTitle: ctx.noteName,
          headings: ctx.headings,
          ...(ctx.vaultNoteNames ? { vaultNoteNames: ctx.vaultNoteNames } : {}),
          ...(ctx.vaultTags ? { vaultTags: ctx.vaultTags } : {}),
        });

        const abort = new AbortController();
        this.activeAbort = abort;
        this.setBusy(true);

        let replacement: DictationCleanupReplacementInput = {
          token,
          cleanedText: targetSlice.text,
          accepted: false,
        };

        try {
          const res = await this.opts.cleanupApi(
            ctx.vaultId,
            {
              text: targetSlice.text,
              relPath: ctx.notePath,
              mode: 'live',
              ...(ctx.manualOverride ? { manual: true } : {}),
              ...(ctx.language ? { language: ctx.language } : {}),
              ...(ctx.sttHasPunctuation !== null
                ? { sttHasPunctuation: ctx.sttHasPunctuation }
                : {}),
              context: cleanupContext,
            },
            abort.signal,
          );
          if (this.generation !== gen || abort.signal.aborted) {
            bridge.unregisterCleanupRanges([token]);
            break;
          }
          replacement = {
            token,
            cleanedText: res.cleanedText,
            accepted: !res.skippedReason,
          };
        } catch (err) {
          if (this.generation !== gen || abort.signal.aborted) {
            bridge.unregisterCleanupRanges([token]);
            break;
          }
          const message = err instanceof Error ? err.message : 'Dictation cleanup failed.';
          this.opts.onWarning?.(message);
          replacement = {
            token,
            cleanedText: targetSlice.text,
            accepted: false,
          };
        } finally {
          if (this.activeAbort === abort) {
            this.activeAbort = null;
          }
        }

        if (this.generation !== gen) break;
        const latestBridge = this.opts.getContext().getEditorBridge();
        if (!latestBridge) break;

        const applied = latestBridge.applyCleanupReplacements([replacement]);
        if (applied.appliedCount > 0) {
          this.opts.onApplied?.({ appliedCount: applied.appliedCount, mode: 'live' });
        }

        // Continue draining if Stop flush is active or another trigger arrived while in flight.
        if (isStopFlush || this.liveNeedsRecheck || this.liveForceNext) {
          continue;
        }
        // Also re-check if remaining pending buffer still exceeds threshold.
        const remaining = latestBridge.getPendingSpans();
        if (remaining.length > 0) {
          const latestDoc = latestBridge.getDocText();
          const more = remaining.some(
            (s) =>
              selectLiveCleanupSlice(s, latestDoc, {
                forceAll: false,
                ...(this.opts.bufferTriggerChars !== undefined
                  ? { triggerChars: this.opts.bufferTriggerChars }
                  : {}),
                ...(this.opts.hardMaxChars !== undefined
                  ? { hardMaxChars: this.opts.hardMaxChars }
                  : {}),
              }) !== null,
          );
          if (more) continue;
        }
        break;
      }
    } finally {
      if (this.generation === gen) {
        this.liveRunning = false;
        this.liveStopFlush = false;
        this.setBusy(false);
        this.resolveLiveDrainWaiters();
      }
    }
  }

  // ---- Mode 'on-stop' & explicit manual one-off -----------------------------

  /**
   * Sends all uncleaned, non-`userEdited` dictated spans (safely chunked at
   * <= 4,000 chars) to the cleanup endpoint and applies all surviving
   * replacements as **one single undoable CM6 transaction**.
   */
  async runOnStopCleanup(opts: { manual: boolean }): Promise<DictationCleanupApplyResult> {
    this.clearPauseTimer();
    const gen = this.generation;
    const ctx = this.opts.getContext();
    const bridge = ctx.getEditorBridge();
    if (!bridge || !ctx.notePath) {
      return { appliedCount: 0, discardedCount: 0, unchangedCount: 0 };
    }

    const spans = bridge.getUncleanedSpans();
    if (spans.length === 0) {
      return { appliedCount: 0, discardedCount: 0, unchangedCount: 0 };
    }

    const docText = bridge.getDocText();
    const chunkJobs: Array<{
      token: string;
      from: number;
      to: number;
      expectedText: string;
    }> = [];

    for (const span of spans) {
      const chunks = splitSpanIntoCleanupChunks(span, docText);
      for (const chunk of chunks) {
        chunkJobs.push({
          token: this.nextToken(opts.manual ? 'manual' : 'stop'),
          from: chunk.from,
          to: chunk.to,
          expectedText: chunk.text,
        });
      }
    }

    if (chunkJobs.length === 0) {
      return { appliedCount: 0, discardedCount: 0, unchangedCount: 0 };
    }

    // Register ALL chunk ranges upfront before awaiting any network request so
    // any concurrent user edits while any chunk is in flight taint that chunk.
    bridge.registerCleanupRanges(chunkJobs);

    const abort = new AbortController();
    this.activeAbort = abort;
    this.setBusy(true);

    const replacements: DictationCleanupReplacementInput[] = [];
    let prevCleanedTail: string | undefined;

    try {
      for (let i = 0; i < chunkJobs.length; i++) {
        if (this.generation !== gen || abort.signal.aborted) break;
        const job = chunkJobs[i]!;
        const prevJob = i > 0 ? chunkJobs[i - 1]! : null;
        const isContiguous = prevJob !== null && prevJob.to === job.from;
        const precedingOverride =
          isContiguous && prevCleanedTail !== undefined
            ? prevCleanedTail.slice(
                Math.max(0, prevCleanedTail.length - NOTE_DICTATION_CLEANUP_MAX_PRECEDING_CHARS),
              )
            : undefined;

        const cleanupContext = extractDictationCleanupContext({
          docText,
          spanFrom: job.from,
          noteTitle: ctx.noteName,
          headings: ctx.headings,
          ...(precedingOverride !== undefined ? { precedingOverride } : {}),
          ...(ctx.vaultNoteNames ? { vaultNoteNames: ctx.vaultNoteNames } : {}),
          ...(ctx.vaultTags ? { vaultTags: ctx.vaultTags } : {}),
        });

        const useManualFlag = opts.manual || Boolean(ctx.manualOverride);
        const res = await this.opts.cleanupApi(
          ctx.vaultId,
          {
            text: job.expectedText,
            relPath: ctx.notePath,
            mode: opts.manual ? 'manual' : 'on-stop',
            ...(useManualFlag ? { manual: true } : {}),
            ...(ctx.language ? { language: ctx.language } : {}),
            ...(ctx.sttHasPunctuation !== null
              ? { sttHasPunctuation: ctx.sttHasPunctuation }
              : {}),
            context: cleanupContext,
          },
          abort.signal,
        );

        if (this.generation !== gen || abort.signal.aborted) break;

        replacements.push({
          token: job.token,
          cleanedText: res.cleanedText,
          accepted: !res.skippedReason,
        });
        prevCleanedTail = res.cleanedText;
      }

      if (this.generation !== gen || abort.signal.aborted) {
        bridge.unregisterCleanupRanges(chunkJobs.map((j) => j.token));
        return { appliedCount: 0, discardedCount: chunkJobs.length, unchangedCount: 0 };
      }

      const latestBridge = this.opts.getContext().getEditorBridge();
      if (!latestBridge) {
        return { appliedCount: 0, discardedCount: chunkJobs.length, unchangedCount: 0 };
      }

      const result = latestBridge.applyCleanupReplacements(replacements);
      if (result.appliedCount > 0) {
        this.opts.onApplied?.({
          appliedCount: result.appliedCount,
          mode: opts.manual ? 'manual' : 'on-stop',
        });
      }
      return result;
    } catch (err) {
      bridge.unregisterCleanupRanges(chunkJobs.map((j) => j.token));
      if (this.generation === gen && !abort.signal.aborted) {
        const message = err instanceof Error ? err.message : 'Dictation cleanup failed.';
        this.opts.onWarning?.(message);
      }
      return { appliedCount: 0, discardedCount: chunkJobs.length, unchangedCount: 0 };
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      if (this.generation === gen) {
        this.setBusy(false);
      }
    }
  }
}
