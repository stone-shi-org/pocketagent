/**
 * PA-283 (Notes Annotations 3/5):
 * Zero-CodeMirror debounced idle write-back scheduler shared between
 * `NotesVaultPage` (which must keep CodeMirror strictly lazy-loaded for
 * desktop only) and `cm-annotations.ts`.
 */

export const ANNOTATION_WRITEBACK_IDLE_MS = 600;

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
