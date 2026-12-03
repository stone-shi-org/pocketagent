import { describe, expect, it } from 'vitest';
import {
  judgeUtterance,
  SpeechEndpointer,
  TabAudioUtteranceBuffer,
  TARGET_SAMPLE_RATE,
} from './audio-pipeline.js';

function frameWithAmplitude(amp: number, len = 128): Float32Array {
  const arr = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    arr[i] = i % 2 === 0 ? amp : -amp;
  }
  return arr;
}

describe('extension audio pipeline (PA-214)', () => {
  it('endpoints speech after hangover and resamples 48kHz frames to 16kHz PCM16', () => {
    const buffer = new TabAudioUtteranceBuffer(48_000, { hangoverMs: 800, minSpeechMs: 250 });
    const frameMs = (128 / 48_000) * 1000;
    let now = 0;

    // 150ms silence to settle ambient noise floor
    for (let i = 0; i < 60; i++) {
      expect(buffer.pushFrame(frameWithAmplitude(0.001), now)).toBeNull();
      now += frameMs;
    }

    // 600ms speech
    for (let i = 0; i < 225; i++) {
      expect(buffer.pushFrame(frameWithAmplitude(0.15), now)).toBeNull();
      now += frameMs;
    }

    // 900ms trailing silence -> should emit exactly one utterance right at ~800ms hangover
    let emitted = null;
    for (let i = 0; i < 360; i++) {
      const u = buffer.pushFrame(frameWithAmplitude(0.001), now);
      if (u) {
        emitted = u;
        break;
      }
      now += frameMs;
    }

    expect(emitted).not.toBeNull();
    expect(emitted!.voicedMs).toBeGreaterThanOrEqual(550);
    expect(emitted!.durationMs).toBeGreaterThanOrEqual(1350);
    // ~1.4s at 16kHz * 2 bytes/sample ≈ 44.8KB
    expect(emitted!.pcmBytes).toBeGreaterThan(TARGET_SAMPLE_RATE * 2 * 1.1);
    expect(emitted!.audioBase64.length).toBeGreaterThan(1000);
  });

  it('drops filler/hallucinations and passes real questions through judgeUtterance', () => {
    expect(judgeUtterance({ text: 'hmm yeah' }).verdict).toBe('drop');
    expect(judgeUtterance({ text: '[BLANK_AUDIO]' }).verdict).toBe('drop');
    expect(judgeUtterance({ text: 'okay' }).verdict).toBe('review');
    expect(
      judgeUtterance({
        text: 'How would you design a distributed rate limiter?',
        voicedMs: 2200,
        words: [
          { word: 'How', confidence: 0.96 },
          { word: 'would', confidence: 0.95 },
          { word: 'you', confidence: 0.98 },
          { word: 'design', confidence: 0.94 },
        ],
      }).verdict,
    ).toBe('send');
  });

  it('rejects brief transient clicks below minSpeechMs', () => {
    const ep = new SpeechEndpointer();
    expect(ep.push(0.001, 0)).toBeNull();
    expect(ep.push(0.2, 100)).toBe('speech_start');
    expect(ep.push(0.2, 180)).toBeNull();
    expect(ep.push(0.001, 200)).toBeNull();
    expect(ep.push(0.001, 1050)).toBeNull();
    expect(ep.isSpeaking()).toBe(false);
  });
});
