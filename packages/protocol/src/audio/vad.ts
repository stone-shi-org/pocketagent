/**
 * Voice-activity endpointing shared across PocketAgent's web live-listen
 * (`apps/web/src/audio`) and Page Watch extension (`apps/extension`) (PA-20 /
 * PA-85 / PA-216).
 *
 * Pure and stateful-but-isolated (no browser APIs) so both the web app and the
 * Chrome extension offscreen document run the exact same RMS-energy state
 * machine with hysteresis, adaptive ambient noise floor, voiced-ratio
 * transient rejection, and hangover timer — never a diverging copy.
 */

export interface VadOptions {
  /**
   * RMS at or above which a frame counts as speech — an *absolute floor*
   * since PA-85, not the whole rule: the effective threshold is this or the
   * tracked ambient noise floor times `noiseMarginMultiplier`, whichever is
   * higher (see `SpeechEndpointer.effectiveThresholds`).
   */
  speechThreshold: number;
  /** RMS below which a frame counts as silence. Lower than `speechThreshold`
   *  (hysteresis) so energy hovering right at one level doesn't chatter
   *  between states frame to frame. Also an absolute floor, scaled with
   *  `speechThreshold` when the adaptive threshold wins. */
  silenceThreshold: number;
  /** Continuous silence (ms) required before declaring end-of-turn — the
   *  "trailing silence hangover" the PA-20 ticket calls out as the main
   *  quality knob for false triggers (a mid-sentence thinking pause). */
  hangoverMs: number;
  /**
   * Speech shorter than this (ms) is discarded as noise rather than
   * producing a `speech_end` transition — a cough or a door slam should not
   * submit an empty/garbage utterance.
   *
   * PA-85 deliberately did **not** raise this: a spoken "yes" or "no" runs
   * about 300-400ms, so short *and* junk is separated from short *and* meant
   * by `utterance-harness.ts`, which has the transcript and ASR confidence.
   */
  minSpeechMs: number;
  /**
   * PA-85: the longest a single run of speech may last before it is closed
   * out regardless of what the energy is doing, preventing unbounded audio
   * buffering when ambient noise stays above `silenceThreshold`.
   */
  maxSpeechMs: number;
  /**
   * PA-318: optional soft chunk limit (ms) for continuous prose dictation.
   * Once speech has lasted at least `softMaxSpeechMs`, a brief energy dip of
   * `softDipMs` (rather than the full `hangoverMs`) cleanly closes the chunk
   * at a word/breath boundary before `maxSpeechMs` forces a hard cut.
   */
  softMaxSpeechMs?: number;
  /**
   * PA-318: brief silence/energy-dip duration (ms) used once `softMaxSpeechMs`
   * has elapsed (defaults to 120 ms when `softMaxSpeechMs` is set).
   */
  softDipMs?: number;
  /**
   * PA-85: how many times the tracked ambient noise floor a frame must
   * exceed to count as speech. Only ever makes the gate *stricter* (the
   * absolute floor is a minimum).
   */
  noiseMarginMultiplier: number;
  /**
   * PA-85: of the frames that carried *any* sound (voiced + hysteresis-band,
   * deliberately excluding silent frames so internal pauses are not penalized),
   * the fraction that must have exceeded the speech threshold for the run to
   * count as speech rather than a sharp transient with a decay tail.
   */
  minVoicedRatio: number;
}

export const DEFAULT_VAD_OPTIONS: VadOptions = {
  speechThreshold: 0.02,
  silenceThreshold: 0.012,
  hangoverMs: 800,
  minSpeechMs: 250,
  // 30s. Safety bound rather than a turn-detection knob — `hangoverMs` ends a
  // normal turn, and this only fires when ambient noise keeps energy elevated.
  maxSpeechMs: 30_000,
  noiseMarginMultiplier: 2.5,
  minVoicedRatio: 0.35,
};

/**
 * PA-214 / PA-216: Speech-watch VAD preset using a 500ms trailing-silence
 * hangover (vs. 800ms for live-listen mic) to hit the <= 2.0s p50 end-of-speech
 * latency budget while still rejecting thumps and brief transients.
 */
export const PAGE_WATCH_SPEECH_VAD_OPTIONS: VadOptions = {
  ...DEFAULT_VAD_OPTIONS,
  hangoverMs: 500,
};

/**
 * PA-318: Hands-free prose dictation VAD preset for batch STT models.
 * Keeps an 800ms natural-pause hangover while softly splitting continuous
 * monologues at a brief 120ms energy dip past 12s (and hard-capping at 15s)
 * so long paragraphs commit steadily without slicing mid-word.
 */
export const NOTE_DICTATION_VAD_OPTIONS: VadOptions = {
  ...DEFAULT_VAD_OPTIONS,
  hangoverMs: 800,
  softMaxSpeechMs: 12_000,
  softDipMs: 120,
  maxSpeechMs: 15_000,
};

/**
 * PA-85: how fast the ambient noise floor estimate follows the room.
 * Applied once per 128-sample render quantum while idle (~2.7ms at 48kHz),
 * settling in ~50-60ms of silence.
 */
const NOISE_FLOOR_ALPHA = 0.05;

/**
 * PA-83 #1: maps the Settings page's user-facing "turn detection" knobs onto
 * the RMS thresholds `SpeechEndpointer` actually reads. Anchored so
 * `sensitivity === 5` reproduces `DEFAULT_VAD_OPTIONS`'s thresholds exactly.
 */
export function vadOptionsForSensitivity(sensitivity: number, silenceMs: number): VadOptions {
  const clampedSensitivity = Math.min(10, Math.max(1, Math.round(sensitivity)));
  const factor = 0.8 ** (clampedSensitivity - 5);
  return {
    speechThreshold: DEFAULT_VAD_OPTIONS.speechThreshold * factor,
    silenceThreshold: DEFAULT_VAD_OPTIONS.silenceThreshold * factor,
    hangoverMs: Math.min(3000, Math.max(200, Math.round(silenceMs))),
    minSpeechMs: DEFAULT_VAD_OPTIONS.minSpeechMs,
    maxSpeechMs: DEFAULT_VAD_OPTIONS.maxSpeechMs,
    noiseMarginMultiplier: DEFAULT_VAD_OPTIONS.noiseMarginMultiplier,
    minVoicedRatio: DEFAULT_VAD_OPTIONS.minVoicedRatio,
  };
}

export type VadTransition = 'speech_start' | 'speech_end' | null;

/** Root-mean-square energy of one audio frame — the endpointer's only input. */
export function rms(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
  return Math.sqrt(sum / frame.length);
}

/**
 * A two-state (`idle` / `speaking`) endpointer. Feed it one frame's RMS and
 * timestamp at a time; it reports a transition exactly when one happens, and
 * `null` on every other frame.
 */
export class SpeechEndpointer {
  private state: 'idle' | 'speaking' = 'idle';
  private silenceSinceMs: number | null = null;
  private speechStartedAtMs: number | null = null;
  private noiseFloor: number | null = null;
  private voicedFrames = 0;
  private bandFrames = 0;
  private lastRunVoicedMs: number | null = null;

  constructor(private readonly opts: VadOptions = DEFAULT_VAD_OPTIONS) {}

  private effectiveThresholds(): { speech: number; silence: number } {
    const adaptiveSpeech = (this.noiseFloor ?? 0) * this.opts.noiseMarginMultiplier;
    const speech = Math.max(this.opts.speechThreshold, adaptiveSpeech);
    const hysteresisRatio =
      this.opts.speechThreshold > 0 ? this.opts.silenceThreshold / this.opts.speechThreshold : 1;
    return { speech, silence: Math.min(speech, speech * hysteresisRatio) };
  }

  push(energy: number, atMs: number): VadTransition {
    const { speech, silence } = this.effectiveThresholds();

    if (this.state === 'idle') {
      if (energy >= speech) {
        this.state = 'speaking';
        this.speechStartedAtMs = atMs;
        this.silenceSinceMs = null;
        this.voicedFrames = 1;
        this.bandFrames = 0;
        return 'speech_start';
      }
      this.noiseFloor =
        this.noiseFloor === null
          ? energy
          : this.noiseFloor * (1 - NOISE_FLOOR_ALPHA) + energy * NOISE_FLOOR_ALPHA;
      return null;
    }

    if (energy >= speech) this.voicedFrames++;
    else if (energy >= silence) this.bandFrames++;

    if (this.speechStartedAtMs !== null && atMs - this.speechStartedAtMs >= this.opts.maxSpeechMs) {
      const sustained = this.isSustained();
      const voiced = atMs - this.speechStartedAtMs;
      this.reset();
      this.lastRunVoicedMs = voiced;
      return sustained ? 'speech_end' : null;
    }

    if (energy < silence) {
      if (this.silenceSinceMs === null) {
        this.silenceSinceMs = atMs;
      }
      const inSoftWindow =
        this.opts.softMaxSpeechMs !== undefined &&
        this.speechStartedAtMs !== null &&
        atMs - this.speechStartedAtMs >= this.opts.softMaxSpeechMs;
      const effectiveHangoverMs = inSoftWindow
        ? Math.min(this.opts.hangoverMs, this.opts.softDipMs ?? 120)
        : this.opts.hangoverMs;
      if (atMs - this.silenceSinceMs >= effectiveHangoverMs) {
        const longEnough =
          this.speechStartedAtMs !== null &&
          this.silenceSinceMs - this.speechStartedAtMs >= this.opts.minSpeechMs;
        const sustained = this.isSustained();
        const voiced = this.speechStartedAtMs !== null ? this.silenceSinceMs - this.speechStartedAtMs : null;
        this.reset();
        this.lastRunVoicedMs = voiced;
        return longEnough && sustained ? 'speech_end' : null;
      }
      return null;
    }

    this.silenceSinceMs = null;
    return null;
  }

  lastVoicedMs(): number | null {
    return this.lastRunVoicedMs;
  }

  private isSustained(): boolean {
    const audible = this.voicedFrames + this.bandFrames;
    return audible > 0 && this.voicedFrames / audible >= this.opts.minVoicedRatio;
  }

  reset(): void {
    this.state = 'idle';
    this.silenceSinceMs = null;
    this.speechStartedAtMs = null;
    this.voicedFrames = 0;
    this.bandFrames = 0;
  }

  isSpeaking(): boolean {
    return this.state === 'speaking';
  }

  noiseFloorEstimate(): number | null {
    return this.noiseFloor;
  }
}
