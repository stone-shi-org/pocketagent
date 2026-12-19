/**
 * PA-85 / PA-216: shared utterance harness deciding whether a transcribed
 * utterance is substantive speech vs. filler/hallucination/noise.
 *
 * Pure and browser-API-free so `apps/web` (live-listen), `apps/extension`
 * (Page Watch speech), and `apps/server` (`POST /api/page-watch/:id/audio`)
 * all share the exact same rules with zero divergence.
 */

import type { TranscriptWord } from '../voice-audio.js';

export type UtteranceVerdict = 'send' | 'review' | 'drop';

export interface UtteranceJudgement {
  verdict: UtteranceVerdict;
  /** Human-readable reason, surfaced in UI telemetry and asserted in tests. */
  reason: string;
  /** Normalized form used for rule evaluation (never alters the raw transcript on `send`). */
  normalized: string;
}

const FILLER_TOKENS: ReadonlySet<string> = new Set([
  'oh', 'ooh', 'ah', 'aah', 'ha', 'haha', 'hm', 'hmm', 'hmmm', 'huh',
  'uh', 'uhh', 'um', 'umm', 'er', 'err', 'erm', 'mm', 'mmm', 'mhm',
  'mmhmm', 'mhmm', 'uhhuh', 'uhhum', 'eh', 'ugh', 'oof', 'phew', 'tsk',
  // "yeah" and its variants sit here on PA-85's evidence ("oh, yeah, hum"
  // invented out of non-speech sounds); "yes" is deliberately excluded so
  // deliberate approval replies still pass.
  'yeah', 'yea', 'yeh', 'yep', 'yup', 'ya',
]);

const AMBIGUOUS_ACKS: ReadonlySet<string> = new Set([
  'ok', 'okay', 'okey', 'right', 'sure', 'well', 'so', 'like', 'anyway',
  'alright',
]);

const HALLUCINATION_PHRASES: ReadonlySet<string> = new Set([
  'thank you', 'thanks', 'thank you very much', 'thanks for watching',
  'please subscribe', 'subscribe',
  'blank audio', 'blank_audio', 'silence', 'music', 'inaudible',
  'foreign', 'applause', 'laughter', 'noise', 'beep', 'bye', 'bye bye',
  'you', 'the', 'a',
]);

/**
 * PA-318: Prose-safe non-speech hallucination set for Notes dictation.
 * Deliberately excludes real conversational words like "thank you", "thanks",
 * "right", "okay", "bye", "you", "the", "a" so normal dictated prose is never
 * dropped or parked.
 */
const DICTATION_NON_SPEECH_PHRASES: ReadonlySet<string> = new Set([
  'blank audio', 'blank_audio', 'silence', 'music', 'inaudible',
  'foreign', 'applause', 'laughter', 'noise', 'beep', 'no speech', 'nospeech',
  'background noise', 'sigh', 'cough', 'snoring', 'footsteps', 'cheering',
  'clapping', 'thanks for watching', 'thank you for watching',
  'please subscribe', 'subscribe', 'subtitles by', 'amara org',
]);

const DROP_BELOW_MEAN_CONFIDENCE = 0.35;
const REVIEW_BELOW_MEAN_CONFIDENCE = 0.6;
const MAX_PLAUSIBLE_WORDS_PER_SECOND = 7;

function isLexicalWord(word: string): boolean {
  const trimmed = word.trim();
  if (!trimmed) return false;
  if (/^<[^>]*>$/.test(trimmed)) return false;
  return /[\p{L}\p{N}]/u.test(trimmed);
}

function stripBrackets(text: string): string {
  return text.replace(/[[({<]([^\])}>]*)[\])}>]/g, ' $1 ');
}

export function normalizeUtterance(text: string): string {
  return stripBrackets(text)
    .toLowerCase()
    .replace(/[_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isAllFiller(tokens: string[]): boolean {
  return (
    tokens.length > 0 &&
    tokens.every((t) => FILLER_TOKENS.has(t.replace(/'/g, '')) || AMBIGUOUS_ACKS.has(t.replace(/'/g, '')))
  );
}

export interface HarnessInput {
  /** live-stt's transcript, exactly as returned. */
  text: string;
  /** Per-word confidence when reported by live-stt (LS-7); absent means no signal. */
  words?: TranscriptWord[];
  /** live-stt's measurement of the uploaded audio's length. */
  durationSec?: number;
  /** Endpointer's span from start-of-speech to end-of-hangover (last-resort denominator). */
  durationMs?: number;
  /** Endpointer's measured voiced span excluding hangover (preferred denominator). */
  voicedMs?: number;
}

function firstUsableSeconds(candidates: (number | undefined)[]): number | undefined {
  for (const value of candidates) {
    if (value !== undefined && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

export function judgeUtterance(input: HarnessInput): UtteranceJudgement {
  const normalized = normalizeUtterance(input.text);
  if (!normalized) {
    return { verdict: 'drop', reason: 'nothing intelligible', normalized };
  }

  if (HALLUCINATION_PHRASES.has(normalized)) {
    return { verdict: 'drop', reason: `non-speech artifact ("${normalized}")`, normalized };
  }

  const tokens = normalized.split(' ').filter(Boolean);
  const bareTokens = tokens.map((t) => t.replace(/'/g, ''));

  if (tokens.length === 1 && AMBIGUOUS_ACKS.has(bareTokens[0]!) && !FILLER_TOKENS.has(bareTokens[0]!)) {
    return { verdict: 'review', reason: `just "${normalized}" — parked rather than sent`, normalized };
  }

  if (isAllFiller(tokens)) {
    return { verdict: 'drop', reason: `filler only ("${normalized}")`, normalized };
  }

  const lexical = input.words?.filter((w) => isLexicalWord(w.word)) ?? [];
  const confidences = lexical
    .map((w) => w.confidence)
    .filter((c): c is number => typeof c === 'number' && Number.isFinite(c) && c > 0 && c <= 1);

  if (confidences.length > 0) {
    const mean = confidences.reduce((sum, c) => sum + c, 0) / confidences.length;
    if (mean <= DROP_BELOW_MEAN_CONFIDENCE) {
      return {
        verdict: 'drop',
        reason: `very low confidence (${mean.toFixed(2)})`,
        normalized,
      };
    }
    if (mean < REVIEW_BELOW_MEAN_CONFIDENCE) {
      return {
        verdict: 'review',
        reason: `low confidence (${mean.toFixed(2)}) — parked rather than sent`,
        normalized,
      };
    }
  }

  const seconds = firstUsableSeconds([
    input.voicedMs !== undefined ? input.voicedMs / 1000 : undefined,
    input.durationSec,
    input.durationMs !== undefined ? input.durationMs / 1000 : undefined,
  ]);
  const wordCount = lexical.length > 0 ? lexical.length : tokens.length;
  if (wordCount > 1 && seconds !== undefined) {
    const wordsPerSecond = wordCount / seconds;
    if (wordsPerSecond > MAX_PLAUSIBLE_WORDS_PER_SECOND) {
      return {
        verdict: 'review',
        reason: `implausible speech rate (${wordsPerSecond.toFixed(1)} words/sec) — parked rather than sent`,
        normalized,
      };
    }
  }

  return { verdict: 'send', reason: 'passed', normalized };
}

export interface DictationJudgement {
  keep: boolean;
  reason: string;
  normalized: string;
}

/**
 * PA-318: Loosened prose-safe filter for batch Notes dictation.
 *
 * Drops only empty transcripts, Whisper/blank-audio non-speech hallucinations
 * (e.g. `[BLANK_AUDIO]`, `(music)`, `thanks for watching`), and utterances whose
 * reported mean per-word confidence is `<= 0.35`. Unlike agent-command mode's
 * `judgeUtterance`, never drops `"thank you"` or parks `"right"` / `"okay"`.
 */
export function judgeDictationUtterance(input: HarnessInput): DictationJudgement {
  const normalized = normalizeUtterance(input.text);
  if (!normalized) {
    return { keep: false, reason: 'nothing intelligible', normalized };
  }

  if (DICTATION_NON_SPEECH_PHRASES.has(normalized)) {
    return { keep: false, reason: `non-speech artifact ("${normalized}")`, normalized };
  }

  const lexical = input.words?.filter((w) => isLexicalWord(w.word)) ?? [];
  const confidences = lexical
    .map((w) => w.confidence)
    .filter((c): c is number => typeof c === 'number' && Number.isFinite(c) && c > 0 && c <= 1);

  if (confidences.length > 0) {
    const mean = confidences.reduce((sum, c) => sum + c, 0) / confidences.length;
    if (mean <= DROP_BELOW_MEAN_CONFIDENCE) {
      return {
        keep: false,
        reason: `very low confidence (${mean.toFixed(2)})`,
        normalized,
      };
    }
  }

  return { keep: true, reason: 'passed', normalized };
}
