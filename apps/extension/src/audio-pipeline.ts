import type { TranscriptWord } from '@pocketagent/protocol';

/**
 * PA-214 (Page Watch Phase 0): pure audio VAD + PCM16 + utterance harness for
 * the extension offscreen document.
 *
 * Parameters and rules mirror `apps/web/src/audio/vad.ts`,
 * `apps/web/src/audio/pcm.ts`, and `apps/web/src/audio/utterance-harness.ts`
 * so Phase 0 measurements reflect PocketAgent's real voice pipeline directly.
 */

export const TARGET_SAMPLE_RATE = 16_000;

export interface VadOptions {
  speechThreshold: number;
  silenceThreshold: number;
  hangoverMs: number;
  minSpeechMs: number;
  maxSpeechMs: number;
  noiseMarginMultiplier: number;
  minVoicedRatio: number;
}

export const DEFAULT_VAD_OPTIONS: VadOptions = {
  speechThreshold: 0.02,
  silenceThreshold: 0.012,
  hangoverMs: 800,
  minSpeechMs: 250,
  maxSpeechMs: 30_000,
  noiseMarginMultiplier: 2.5,
  minVoicedRatio: 0.35,
};

const NOISE_FLOOR_ALPHA = 0.05;

export type VadTransition = 'speech_start' | 'speech_end' | null;

export function rms(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
  return Math.sqrt(sum / frame.length);
}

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
      if (this.silenceSinceMs === null) this.silenceSinceMs = atMs;
      if (atMs - this.silenceSinceMs >= this.opts.hangoverMs) {
        const longEnough =
          this.speechStartedAtMs !== null &&
          this.silenceSinceMs - this.speechStartedAtMs >= this.opts.minSpeechMs;
        const sustained = this.isSustained();
        const voiced =
          this.speechStartedAtMs !== null ? this.silenceSinceMs - this.speechStartedAtMs : null;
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

  isSpeaking(): boolean {
    return this.state === 'speaking';
  }

  reset(): void {
    this.state = 'idle';
    this.silenceSinceMs = null;
    this.speechStartedAtMs = null;
    this.voicedFrames = 0;
    this.bandFrames = 0;
  }

  private isSustained(): boolean {
    const audible = this.voicedFrames + this.bandFrames;
    return audible > 0 && this.voicedFrames / audible >= this.opts.minVoicedRatio;
  }
}

export function resampleLinear(
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Float32Array {
  if (inputRate === outputRate || input.length === 0) return input;
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const lo = Math.floor(srcIndex);
    const hi = Math.min(lo + 1, input.length - 1);
    const frac = srcIndex - lo;
    output[i] = input[lo]! * (1 - frac) + input[hi]! * frac;
  }
  return output;
}

export function floatTo16BitPcm(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i]!));
    output[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return output;
}

export function int16ArrayToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export type UtteranceVerdict = 'send' | 'review' | 'drop';

export interface UtteranceJudgement {
  verdict: UtteranceVerdict;
  reason: string;
  normalized: string;
}

const FILLER_TOKENS: ReadonlySet<string> = new Set([
  'oh', 'ooh', 'ah', 'aah', 'ha', 'haha', 'hm', 'hmm', 'hmmm', 'huh',
  'uh', 'uhh', 'um', 'umm', 'er', 'err', 'erm', 'mm', 'mmm', 'mhm',
  'mmhmm', 'mhmm', 'uhhuh', 'uhhum', 'eh', 'ugh', 'oof', 'phew', 'tsk',
  'yeah', 'yea', 'yeh', 'yep', 'yup', 'ya',
]);

const AMBIGUOUS_ACKS: ReadonlySet<string> = new Set([
  'ok', 'okay', 'okey', 'right', 'sure', 'well', 'so', 'like', 'anyway', 'alright',
]);

const HALLUCINATION_PHRASES: ReadonlySet<string> = new Set([
  'thank you', 'thanks', 'thank you very much', 'thanks for watching',
  'please subscribe', 'subscribe',
  'blank audio', 'blank_audio', 'silence', 'music', 'inaudible',
  'foreign', 'applause', 'laughter', 'noise', 'beep', 'bye', 'bye bye',
  'you', 'the', 'a',
]);

const DROP_BELOW_MEAN_CONFIDENCE = 0.35;
const REVIEW_BELOW_MEAN_CONFIDENCE = 0.6;
const MAX_PLAUSIBLE_WORDS_PER_SECOND = 7;

function isLexicalWord(word: string): boolean {
  const trimmed = word.trim();
  if (!trimmed || /^<[^>]*>$/.test(trimmed)) return false;
  return /[\p{L}\p{N}]/u.test(trimmed);
}

export function normalizeUtterance(text: string): string {
  return text
    .replace(/[[({<]([^\])}>]*)[\])}>]/g, ' $1 ')
    .toLowerCase()
    .replace(/[_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function judgeUtterance(input: {
  text: string;
  words?: TranscriptWord[];
  durationSec?: number;
  durationMs?: number;
  voicedMs?: number;
}): UtteranceJudgement {
  const normalized = normalizeUtterance(input.text);
  if (!normalized) return { verdict: 'drop', reason: 'nothing intelligible', normalized };
  if (HALLUCINATION_PHRASES.has(normalized)) {
    return { verdict: 'drop', reason: `non-speech artifact ("${normalized}")`, normalized };
  }

  const tokens = normalized.split(' ').filter(Boolean);
  const bareTokens = tokens.map((t) => t.replace(/'/g, ''));

  if (tokens.length === 1 && AMBIGUOUS_ACKS.has(bareTokens[0]!) && !FILLER_TOKENS.has(bareTokens[0]!)) {
    return { verdict: 'review', reason: `just "${normalized}" — parked rather than sent`, normalized };
  }

  if (tokens.every((t) => FILLER_TOKENS.has(t.replace(/'/g, '')) || AMBIGUOUS_ACKS.has(t.replace(/'/g, '')))) {
    return { verdict: 'drop', reason: `filler only ("${normalized}")`, normalized };
  }

  const lexical = input.words?.filter((w) => isLexicalWord(w.word)) ?? [];
  const confidences = lexical
    .map((w) => w.confidence)
    .filter((c): c is number => typeof c === 'number' && Number.isFinite(c) && c > 0 && c <= 1);
  if (confidences.length > 0) {
    const mean = confidences.reduce((sum, c) => sum + c, 0) / confidences.length;
    if (mean <= DROP_BELOW_MEAN_CONFIDENCE) {
      return { verdict: 'drop', reason: `very low confidence (${mean.toFixed(2)})`, normalized };
    }
    if (mean < REVIEW_BELOW_MEAN_CONFIDENCE) {
      return { verdict: 'review', reason: `low confidence (${mean.toFixed(2)})`, normalized };
    }
  }

  const seconds = [
    input.voicedMs !== undefined ? input.voicedMs / 1000 : undefined,
    input.durationSec,
    input.durationMs !== undefined ? input.durationMs / 1000 : undefined,
  ].find((v): v is number => v !== undefined && Number.isFinite(v) && v > 0);
  const wordCount = lexical.length > 0 ? lexical.length : tokens.length;
  if (wordCount > 1 && seconds !== undefined && wordCount / seconds > MAX_PLAUSIBLE_WORDS_PER_SECOND) {
    return {
      verdict: 'review',
      reason: `implausible speech rate (${(wordCount / seconds).toFixed(1)} words/sec)`,
      normalized,
    };
  }

  return { verdict: 'send', reason: 'passed', normalized };
}

export interface CapturedTabUtterance {
  audioBase64: string;
  pcmBytes: number;
  durationMs: number;
  voicedMs: number;
  speechEndedAtMs: number;
}

/**
 * Buffers Float32 frames from an AudioWorklet and emits resampled 16kHz mono
 * PCM16 utterances on each VAD `speech_end`.
 */
export class TabAudioUtteranceBuffer {
  private readonly endpointer: SpeechEndpointer;
  private chunks: Float32Array[] = [];
  private speechStartedAtMs = 0;

  constructor(
    private readonly nativeSampleRate: number,
    vadOptions: Partial<VadOptions> = {},
  ) {
    this.endpointer = new SpeechEndpointer({ ...DEFAULT_VAD_OPTIONS, ...vadOptions });
  }

  pushFrame(frame: Float32Array, atMs: number): CapturedTabUtterance | null {
    const energy = rms(frame);
    const wasSpeaking = this.endpointer.isSpeaking();
    const transition = this.endpointer.push(energy, atMs);

    if (transition === 'speech_start') {
      this.chunks = [frame];
      this.speechStartedAtMs = atMs;
      return null;
    }
    if (this.endpointer.isSpeaking()) {
      this.chunks.push(frame);
      return null;
    }
    if (transition === 'speech_end') {
      const totalLength = this.chunks.reduce((sum, c) => sum + c.length, 0);
      const merged = new Float32Array(totalLength);
      let offset = 0;
      for (const chunk of this.chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      const durationMs = Math.max(0, atMs - this.speechStartedAtMs);
      const voicedMs = this.endpointer.lastVoicedMs() ?? durationMs;
      this.chunks = [];

      const resampled = resampleLinear(merged, this.nativeSampleRate, TARGET_SAMPLE_RATE);
      const pcm16 = floatTo16BitPcm(resampled);
      return {
        audioBase64: int16ArrayToBase64(pcm16),
        pcmBytes: pcm16.byteLength,
        durationMs,
        voicedMs,
        speechEndedAtMs: atMs,
      };
    }
    if (wasSpeaking) {
      this.chunks = [];
    }
    return null;
  }

  reset(): void {
    this.chunks = [];
    this.endpointer.reset();
  }
}
