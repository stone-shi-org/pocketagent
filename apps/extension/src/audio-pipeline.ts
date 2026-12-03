import {
  DEFAULT_VAD_OPTIONS,
  PAGE_WATCH_SPEECH_VAD_OPTIONS,
  SpeechEndpointer,
  floatTo16BitPcm,
  int16ArrayToBase64,
  judgeUtterance,
  normalizeUtterance,
  resampleLinear,
  rms,
  type HarnessInput,
  type UtteranceJudgement,
  type UtteranceVerdict,
  type VadOptions,
  type VadTransition,
} from '@pocketagent/protocol';

/**
 * PA-214 / PA-216 (Page Watch): extension offscreen audio utterance buffer.
 *
 * Imports `SpeechEndpointer`, `rms`, `resampleLinear`, `floatTo16BitPcm`,
 * `int16ArrayToBase64`, and `judgeUtterance` directly from the shared
 * `@pocketagent/protocol` audio module (same module re-exported by
 * `apps/web/src/audio`) — zero copied VAD or utterance-harness logic.
 */

export {
  DEFAULT_VAD_OPTIONS,
  PAGE_WATCH_SPEECH_VAD_OPTIONS,
  SpeechEndpointer,
  floatTo16BitPcm,
  int16ArrayToBase64,
  judgeUtterance,
  normalizeUtterance,
  resampleLinear,
  rms,
  type HarnessInput,
  type UtteranceJudgement,
  type UtteranceVerdict,
  type VadOptions,
  type VadTransition,
};

export const TARGET_SAMPLE_RATE = 16_000;

export interface CapturedTabUtterance {
  audioBase64: string;
  pcmBytes: number;
  durationMs: number;
  voicedMs: number;
  /** Wall-clock `Date.now()` timestamp at speech_end (safe to compare across offscreen & SW). */
  speechEndedAtMs: number;
}

/**
 * Buffers Float32 frames from an AudioWorklet and emits resampled 16kHz mono
 * PCM16 utterances on each shared-VAD `speech_end`. Defaults to PA-214's
 * 500ms hangover (`PAGE_WATCH_SPEECH_VAD_OPTIONS`).
 */
export class TabAudioUtteranceBuffer {
  private readonly endpointer: SpeechEndpointer;
  private chunks: Float32Array[] = [];
  private speechStartedAtMs = 0;

  constructor(
    private readonly nativeSampleRate: number,
    vadOptions: Partial<VadOptions> = {},
  ) {
    this.endpointer = new SpeechEndpointer({ ...PAGE_WATCH_SPEECH_VAD_OPTIONS, ...vadOptions });
  }

  pushFrame(frame: Float32Array, atMs: number, wallClockNowMs = Date.now()): CapturedTabUtterance | null {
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
        speechEndedAtMs: wallClockNowMs,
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
