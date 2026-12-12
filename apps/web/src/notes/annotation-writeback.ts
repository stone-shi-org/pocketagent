/**
 * PA-283 (Notes Annotations 3/5):
 * Zero-CodeMirror debounced idle write-back scheduler and anchor snapshot
 * helpers shared between `NotesVaultPage`, `useNoteAnnotations`, and
 * `cm-annotations.ts` (so CodeMirror stays strictly lazy-loaded for desktop).
 */

import type {
  BatchNoteAnnotationAnchorPatchItem,
  NoteAnnotation,
} from '@pocketagent/protocol';

export const ANNOTATION_WRITEBACK_IDLE_MS = 600;

/**
 * Snapshot of the stored anchor fields on disk from which a write-back patch
 * was computed, used on HTTP 409 refetch to drop items whose anchor was
 * modified concurrently on another device (e.g. re-attach).
 */
export interface StoredAnnotationAnchorSnapshot {
  quote: {
    exact: string;
    prefix: string;
    suffix: string;
  };
  startOffset: number;
  endOffset: number;
  headingAnchor: string | null;
}

export interface AnchorWriteBackBatch {
  updates: BatchNoteAnnotationAnchorPatchItem[];
  /** Stored anchor snapshot each update was computed from (keyed by annotation id). */
  baseAnchorsById: Record<string, StoredAnnotationAnchorSnapshot>;
  /** Monotonic editor document edit sequence at the time the batch was computed. */
  editSeq: number;
}

export function snapshotStoredAnnotationAnchor(
  ann: Pick<NoteAnnotation, 'quote' | 'startOffset' | 'endOffset' | 'headingAnchor'>,
): StoredAnnotationAnchorSnapshot {
  return {
    quote: {
      exact: ann.quote.exact,
      prefix: ann.quote.prefix,
      suffix: ann.quote.suffix,
    },
    startOffset: ann.startOffset,
    endOffset: ann.endOffset,
    headingAnchor: ann.headingAnchor,
  };
}

export function storedAnchorSnapshotsEqual(
  a: StoredAnnotationAnchorSnapshot,
  b: StoredAnnotationAnchorSnapshot,
): boolean {
  return (
    a.startOffset === b.startOffset &&
    a.endOffset === b.endOffset &&
    a.headingAnchor === b.headingAnchor &&
    a.quote.exact === b.quote.exact &&
    a.quote.prefix === b.quote.prefix &&
    a.quote.suffix === b.quote.suffix
  );
}

/**
 * Debounced idle write-back scheduler with immediate flush (for explicit save,
 * Live → Read switch, or note navigation) and in-flight serialization so
 * concurrent batch PATCHes never collide with HTTP 409.
 */
export class AnnotationWriteBackScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingFn: (() => Promise<void> | void) | null = null;
  private inFlight: Promise<void> | null = null;

  schedule(fn: () => Promise<void> | void, delayMs = ANNOTATION_WRITEBACK_IDLE_MS): void {
    this.pendingFn = fn;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushNow();
    }, Math.max(0, delayMs));
  }

  hasPending(): boolean {
    return this.timer !== null || this.pendingFn !== null;
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingFn = null;
  }

  async flushNow(overrideFn?: () => Promise<void> | void): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (overrideFn) {
      this.pendingFn = overrideFn;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    while (this.pendingFn) {
      const fn = this.pendingFn;
      this.pendingFn = null;
      const run = Promise.resolve().then(() => fn());
      this.inFlight = run;
      try {
        await run;
      } finally {
        if (this.inFlight === run) {
          this.inFlight = null;
        }
      }
    }
  }
}
