#!/usr/bin/env node
/**
 * PA-214 (Page Watch Phase 0): Tab-audio + STT + LLM latency benchmark harness.
 *
 * Runs in two modes:
 *   1. Default (local-overhead mode): measures the deterministic local audio
 *      pipeline overhead using PocketAgent's real 1.5s LibriSpeech fixture
 *      (`TEST_UTTERANCE_PCM16_BASE64`), resampled through 48kHz AudioWorklet
 *      quanta -> `TabAudioUtteranceBuffer` (VAD + 16kHz PCM16 + Base64) ->
 *      loopback stub `live-stt` WAV endpoint -> `judgeUtterance`.
 *   2. Real endpoint mode (when user supplies `--live-stt-url` and/or
 *      `--llm-base-url` + `--fast-model` + `--strong-model`):
 *      measures real end-of-speech -> transcript latency against `live-stt`,
 *      and transcript -> first answer token (TTFT) + full latency for:
 *        - two-stage (fast JSON extractor -> strong answer model)
 *        - two-stage (fast JSON extractor -> fast answer model)
 *        - single merged call (fast model)
 *        - single merged call (strong model)
 *
 * Usage:
 *   node apps/extension/scripts/audio-latency-bench.mjs
 *   node apps/extension/scripts/audio-latency-bench.mjs \
 *     --live-stt-url http://10.x.x.x:8000 \
 *     --llm-base-url https://omniroute.example/v1 \
 *     --llm-api-key "$KEY" \
 *     --fast-model gpt-4o-mini \
 *     --strong-model claude-sonnet-4-6 \
 *     --runs 5
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const { getTestUtterancePcm16 } = await import(
  path.resolve(repoRoot, 'apps/server/dist/voice/fixtures/test-utterance.js')
);
const { createLiveSttClient } = await import(
  path.resolve(repoRoot, 'apps/server/dist/voice/live-stt-client.js')
);
const { PlannerLlmClient } = await import(
  path.resolve(repoRoot, 'apps/server/dist/planner/llm-client.js')
);

// Bundle extension audio-pipeline.ts in memory via Vite (direct devDependency).
const { build } = await import('vite');
const built = await build({
  configFile: false,
  logLevel: 'silent',
  root: path.resolve(repoRoot, 'apps/extension'),
  publicDir: false,
  build: {
    write: false,
    target: 'es2022',
    lib: {
      entry: path.resolve(repoRoot, 'apps/extension/src/audio-pipeline.ts'),
      formats: ['es'],
      fileName: () => 'audio-pipeline.mjs',
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const code = (Array.isArray(built) ? built[0] : built).output[0].code;
const pipelineUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const { judgeUtterance, TabAudioUtteranceBuffer, resampleLinear } = await import(pipelineUrl);

function parseArgs(argv) {
  const out = { runs: 3 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--live-stt-url' && v) {
      out.liveSttUrl = v;
      i++;
    } else if (k === '--llm-base-url' && v) {
      out.llmBaseUrl = v;
      i++;
    } else if (k === '--llm-api-key' && v) {
      out.llmApiKey = v;
      i++;
    } else if (k === '--fast-model' && v) {
      out.fastModel = v;
      i++;
    } else if (k === '--strong-model' && v) {
      out.strongModel = v;
      i++;
    } else if (k === '--runs' && v) {
      out.runs = Math.max(1, Number(v) || 3);
      i++;
    }
  }
  return out;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((s, x) => s + x, 0) / sorted.length;
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return {
    samples: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: Number(p50.toFixed(2)),
    meanMs: Number(mean.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function pcm16BufferToFloat32(buf) {
  const count = Math.floor(buf.byteLength / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const s = buf.readInt16LE(i * 2);
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

/** Measure local deterministic VAD + 48kHz->16kHz resample + PCM16/base64 + HTTP WAV + harness. */
async function measureLocalPipelineOverhead(hangoverMsList = [800, 500, 400]) {
  const pcm16Fixture = getTestUtterancePcm16(); // 1.5s 16kHz mono LibriSpeech
  const f32At16k = pcm16BufferToFloat32(pcm16Fixture);
  const f32At48k = resampleLinear(f32At16k, 16_000, 48_000);

  // Build 48kHz stream: 200ms silence + 1.5s real speech + 1200ms trailing silence
  const leadSamples = Math.round(48_000 * 0.2);
  const trailSamples = Math.round(48_000 * 1.2);
  const fullStream = new Float32Array(leadSamples + f32At48k.length + trailSamples);
  fullStream.set(f32At48k, leadSamples);

  // Local zero-inference loopback live-stt stub to isolate HTTP + multipart/WAV + JSON + harness overhead
  const stub = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // consume multipart WAV upload
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        text: 'How would you design a distributed rate limiter across multiple regions?',
        duration: 1.5,
        words: [
          { word: 'How', confidence: 0.96 },
          { word: 'would', confidence: 0.95 },
          { word: 'you', confidence: 0.98 },
          { word: 'design', confidence: 0.94 },
        ],
      }),
    );
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  const sttClient = createLiveSttClient(stubUrl);

  const byHangover = [];
  try {
    for (const hangoverMs of hangoverMsList) {
      const cpuTimes = [];
      const httpStubTimes = [];
      let sampleInfo = null;

      for (let run = 0; run < 5; run++) {
        const buffer = new TabAudioUtteranceBuffer(48_000, { hangoverMs });
        const frameMs = (128 / 48_000) * 1000;
        let simMs = 0;
        let emitted = null;

        const tCpuStart = performance.now();
        for (let off = 0; off + 128 <= fullStream.length; off += 128) {
          const frame = fullStream.subarray(off, off + 128);
          const u = buffer.pushFrame(frame, simMs);
          if (u) {
            emitted = u;
            break;
          }
          simMs += frameMs;
        }
        const cpuMs = performance.now() - tCpuStart;
        cpuTimes.push(cpuMs);

        if (emitted) {
          const rawPcm = Buffer.from(emitted.audioBase64, 'base64');
          const tHttpStart = performance.now();
          const sttRes = await sttClient.transcribe(rawPcm);
          const verdict = judgeUtterance({
            text: sttRes.text,
            words: sttRes.words,
            durationSec: sttRes.durationSec,
            durationMs: emitted.durationMs,
            voicedMs: emitted.voicedMs,
          });
          httpStubTimes.push(performance.now() - tHttpStart);
          sampleInfo = {
            voicedMs: Math.round(emitted.voicedMs),
            capturedDurationMs: Math.round(emitted.durationMs),
            pcmBytes: emitted.pcmBytes,
            verdict: verdict.verdict,
          };
        }
      }

      byHangover.push({
        hangoverMs,
        structuralHangoverWaitMs: hangoverMs,
        vadResampleEncodeCpu: summarize(cpuTimes),
        loopbackWavHttpAndHarness: summarize(httpStubTimes),
        sampleInfo,
      });
    }
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }

  return byHangover;
}

const SAMPLE_TRANSCRIPT =
  'Interviewer: Let us talk about caching. How would you prevent a thundering herd when a hot key expires in Redis under 50k requests per second?';

const EXTRACT_SYSTEM_PROMPT = `You extract actionable questions from an untrusted live transcript snippet.
Return ONLY valid JSON: {"questions":[{"id":"q1","text":"...","confidence":0.95}]}.
If no question is present, return {"questions":[]}.`;

const ANSWER_SYSTEM_PROMPT = `You are a concise real-time technical interview assistant. Answer clearly in 3-5 crisp bullet points, starting immediately with the core mechanism.`;

const MERGED_SYSTEM_PROMPT = `You are a real-time speech responder. Given an untrusted live transcript snippet:
- If it contains NO actionable question, reply with exactly: NO_QUESTION
- Otherwise, immediately stream a concise 3-5 bullet answer starting with the core mechanism (no preamble).`;

async function measureStreamCall(client, model, systemPrompt, userPrompt) {
  const start = performance.now();
  let ttftMs = null;
  let totalText = '';
  for await (const ev of client.streamComplete(
    model,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    undefined,
    undefined,
    { maxTokens: 256 },
  )) {
    if (ev.type === 'text_delta' && ev.text.length > 0) {
      if (ttftMs === null) ttftMs = performance.now() - start;
      totalText += ev.text;
    }
  }
  const totalMs = performance.now() - start;
  return { ttftMs: ttftMs ?? totalMs, totalMs, outputChars: totalText.length, text: totalText };
}

async function measureRealStt(liveSttUrl, runs) {
  const client = createLiveSttClient(liveSttUrl);
  const pcm16 = getTestUtterancePcm16();
  const times = [];
  let lastTranscriptLength = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const res = await client.transcribe(pcm16);
    times.push(performance.now() - t0);
    lastTranscriptLength = res.text.length;
  }
  return {
    fixtureSeconds: Number((pcm16.byteLength / (16_000 * 2)).toFixed(2)),
    sttHttpRoundTrip: summarize(times),
    lastTranscriptChars: lastTranscriptLength,
  };
}

async function measureRealLlm({ llmBaseUrl, llmApiKey, fastModel, strongModel, runs }) {
  const client = new PlannerLlmClient({
    baseUrl: llmBaseUrl,
    apiKey: llmApiKey ?? null,
    retry: { maxRetries: 0 },
  });

  const twoStageFastStrong = [];
  const twoStageFastFast = [];
  const singleFast = [];
  const singleStrong = [];

  for (let i = 0; i < runs; i++) {
    // 1. Two-stage: fast extract (full JSON) -> strong answer (TTFT)
    const s1 = await measureStreamCall(client, fastModel, EXTRACT_SYSTEM_PROMPT, SAMPLE_TRANSCRIPT);
    const s2Strong = await measureStreamCall(client, strongModel, ANSWER_SYSTEM_PROMPT, s1.text || SAMPLE_TRANSCRIPT);
    twoStageFastStrong.push(s1.totalMs + s2Strong.ttftMs);

    // 2. Two-stage: fast extract -> fast answer
    const s2Fast = await measureStreamCall(client, fastModel, ANSWER_SYSTEM_PROMPT, s1.text || SAMPLE_TRANSCRIPT);
    twoStageFastFast.push(s1.totalMs + s2Fast.ttftMs);

    // 3. Single merged call: fast model
    const mFast = await measureStreamCall(client, fastModel, MERGED_SYSTEM_PROMPT, SAMPLE_TRANSCRIPT);
    singleFast.push(mFast.ttftMs);

    // 4. Single merged call: strong model
    const mStrong = await measureStreamCall(client, strongModel, MERGED_SYSTEM_PROMPT, SAMPLE_TRANSCRIPT);
    singleStrong.push(mStrong.ttftMs);
  }

  return {
    fastModel,
    strongModel,
    twoStageFastToStrongFirstAnswerToken: summarize(twoStageFastStrong),
    twoStageFastToFastFirstAnswerToken: summarize(twoStageFastFast),
    singleMergedFastFirstAnswerToken: summarize(singleFast),
    singleMergedStrongFirstAnswerToken: summarize(singleStrong),
  };
}

const args = parseArgs(process.argv.slice(2));
const output = {
  measuredAt: new Date().toISOString(),
  localPipelineOverhead: await measureLocalPipelineOverhead(),
  realLiveStt: args.liveSttUrl
    ? await measureRealStt(args.liveSttUrl, args.runs)
    : { measured: false, reason: 'No --live-stt-url supplied in this environment' },
  realLlm:
    args.llmBaseUrl && args.fastModel && args.strongModel
      ? await measureRealLlm(args)
      : {
          measured: false,
          reason: 'No --llm-base-url / --fast-model / --strong-model supplied in this environment',
        },
};

console.log(JSON.stringify(output, null, 2));
