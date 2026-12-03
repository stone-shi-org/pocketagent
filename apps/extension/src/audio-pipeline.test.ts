import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VAD_OPTIONS as ProtocolDefaultVad,
  PAGE_WATCH_SPEECH_VAD_OPTIONS as ProtocolSpeechVad,
  SpeechEndpointer as ProtocolEndpointer,
  floatTo16BitPcm as protocolFloatToPcm,
  int16ArrayToBase64 as protocolInt16ToBase64,
  judgeUtterance as protocolJudgeUtterance,
  normalizeUtterance as protocolNormalizeUtterance,
  resampleLinear as protocolResampleLinear,
  rms as protocolRms,
} from '@pocketagent/protocol';
import {
  SpeechEndpointer as WebEndpointer,
  rms as webRms,
} from '../../web/src/audio/vad.js';
import { judgeUtterance as webJudgeUtterance } from '../../web/src/audio/utterance-harness.js';
import { resampleLinear as webResampleLinear } from '../../web/src/audio/pcm.js';
import {
  DEFAULT_VAD_OPTIONS,
  PAGE_WATCH_SPEECH_VAD_OPTIONS,
  SpeechEndpointer,
  TabAudioUtteranceBuffer,
  TARGET_SAMPLE_RATE,
  floatTo16BitPcm,
  int16ArrayToBase64,
  judgeUtterance,
  normalizeUtterance,
  resampleLinear,
  rms,
} from './audio-pipeline.js';

function frameWithAmplitude(amp: number, len = 128): Float32Array {
  const arr = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    arr[i] = i % 2 === 0 ? amp : -amp;
  }
  return arr;
}

describe('extension audio pipeline & shared VAD/utterance module (PA-214 / PA-216)', () => {
  it('imports VAD, PCM, and utterance harness from the shared module (NOT a copy)', () => {
    // Exact reference identity across extension, @pocketagent/protocol, and apps/web/src/audio
    expect(SpeechEndpointer).toBe(ProtocolEndpointer);
    expect(SpeechEndpointer).toBe(WebEndpointer);
    expect(rms).toBe(protocolRms);
    expect(rms).toBe(webRms);
    expect(judgeUtterance).toBe(protocolJudgeUtterance);
    expect(judgeUtterance).toBe(webJudgeUtterance);
    expect(normalizeUtterance).toBe(protocolNormalizeUtterance);
    expect(resampleLinear).toBe(protocolResampleLinear);
    expect(resampleLinear).toBe(webResampleLinear);
    expect(floatTo16BitPcm).toBe(protocolFloatToPcm);
    expect(int16ArrayToBase64).toBe(protocolInt16ToBase64);
    expect(DEFAULT_VAD_OPTIONS).toBe(ProtocolDefaultVad);
    expect(PAGE_WATCH_SPEECH_VAD_OPTIONS).toBe(ProtocolSpeechVad);
    expect(PAGE_WATCH_SPEECH_VAD_OPTIONS.hangoverMs).toBe(500);

    // Source-level guard: extension audio-pipeline.ts must not re-declare copied implementations
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, 'audio-pipeline.ts'), 'utf8');
    expect(src).not.toMatch(/class\s+SpeechEndpointer/);
    expect(src).not.toMatch(/function\s+judgeUtterance/);
    expect(src).not.toMatch(/function\s+resampleLinear/);
    expect(src).not.toMatch(/function\s+floatTo16BitPcm/);
  });

  it('endpoints speech after PA-214 500ms default hangover and resamples 48kHz frames to 16kHz PCM16', () => {
    const buffer = new TabAudioUtteranceBuffer(48_000);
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

    // 600ms trailing silence -> should emit right around 500ms hangover
    let emitted = null;
    for (let i = 0; i < 240; i++) {
      const u = buffer.pushFrame(frameWithAmplitude(0.001), now);
      if (u) {
        emitted = u;
        break;
      }
      now += frameMs;
    }

    expect(emitted).not.toBeNull();
    expect(emitted!.voicedMs).toBeGreaterThanOrEqual(550);
    expect(emitted!.durationMs).toBeGreaterThanOrEqual(1050);
    expect(emitted!.durationMs).toBeLessThan(1250);
    // ~1.1s at 16kHz * 2 bytes/sample ≈ 35KB
    expect(emitted!.pcmBytes).toBeGreaterThan(TARGET_SAMPLE_RATE * 2 * 0.9);
    expect(emitted!.audioBase64.length).toBeGreaterThan(1000);
  });

  it('drops filler ("yeah", "hmm", "[BLANK_AUDIO]") and passes real questions through judgeUtterance', () => {
    expect(judgeUtterance({ text: 'yeah' }).verdict).toBe('drop');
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

  it('rejects a brief thump / desk knock (short transient or decaying tail) with zero utterance emitted', () => {
    const buffer = new TabAudioUtteranceBuffer(48_000);
    const frameMs = (128 / 48_000) * 1000;
    let now = 0;

    // 100ms silence
    for (let i = 0; i < 40; i++) {
      expect(buffer.pushFrame(frameWithAmplitude(0.001), now)).toBeNull();
      now += frameMs;
    }
    // 80ms sharp thump (below 250ms minSpeechMs)
    for (let i = 0; i < 30; i++) {
      expect(buffer.pushFrame(frameWithAmplitude(0.3), now)).toBeNull();
      now += frameMs;
    }
    // 700ms silence -> must NOT emit any utterance
    for (let i = 0; i < 270; i++) {
      expect(buffer.pushFrame(frameWithAmplitude(0.001), now)).toBeNull();
      now += frameMs;
    }
  });
});
