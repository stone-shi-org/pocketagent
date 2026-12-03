import { VoiceTranscribeResponse } from '@pocketagent/protocol';
import { judgeUtterance, TabAudioUtteranceBuffer, type CapturedTabUtterance } from './audio-pipeline.js';
import type { ExtensionMessage } from './messages.js';

/**
 * PA-214 (Page Watch Phase 0): offscreen document for tab-audio capture.
 *
 * Captures the target tab's audio stream via `chromeMediaSource: 'tab'`,
 * immediately re-routes it to `AudioContext.destination` (because Chrome mutes
 * a captured tab by default), taps 128-sample Float32 frames through
 * `pcm-worklet-processor.js`, runs `SpeechEndpointer` + `judgeUtterance`, and
 * posts timing telemetry back to the service worker.
 *
 * Invariant: never logs audio bytes or transcript text.
 */

interface ActiveCapture {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  worklet: AudioWorkletNode;
  buffer: TabAudioUtteranceBuffer;
  serverUrl: string;
  chatId?: string;
  seq: number;
}

let active: ActiveCapture | null = null;

async function stopCapture(): Promise<void> {
  if (!active) return;
  const current = active;
  active = null;
  current.worklet.port.close();
  current.worklet.disconnect();
  current.source.disconnect();
  current.stream.getTracks().forEach((track) => track.stop());
  await current.context.close().catch(() => {});
}

async function handleUtterance(capture: ActiveCapture, utterance: CapturedTabUtterance): Promise<void> {
  const seq = capture.seq++;
  const baseUrl = capture.serverUrl.replace(/\/+$/, '');
  const endpoint = capture.chatId
    ? `${baseUrl}/api/planner/chats/${encodeURIComponent(capture.chatId)}/voice/transcribe`
    : `${baseUrl}/api/voice/transcribe`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        audio: {
          encoding: 'pcm_s16le',
          sampleRateHz: 16_000,
          channels: 1,
          data: utterance.audioBase64,
        },
      }),
    });
    const transcriptReceivedAtMs = performance.now();
    const endOfSpeechToTranscriptMs = Math.max(
      0,
      Math.round(transcriptReceivedAtMs - utterance.speechEndedAtMs),
    );
    if (!res.ok) {
      await chrome.runtime.sendMessage({
        type: 'AUDIO_ERROR',
        message: `Transcription request failed with HTTP ${res.status}.`,
      } satisfies ExtensionMessage);
      return;
    }

    const parsed = VoiceTranscribeResponse.safeParse(await res.json());
    if (!parsed.success) {
      await chrome.runtime.sendMessage({
        type: 'AUDIO_ERROR',
        message: 'Malformed transcription response.',
      } satisfies ExtensionMessage);
      return;
    }

    const judgement = judgeUtterance({
      text: parsed.data.text,
      words: parsed.data.words,
      durationSec: parsed.data.durationSec,
      durationMs: utterance.durationMs,
      voicedMs: utterance.voicedMs,
    });

    await chrome.runtime.sendMessage({
      type: 'AUDIO_METRIC',
      sample: {
        utteranceSeq: seq,
        voicedMs: Math.round(utterance.voicedMs),
        durationMs: Math.round(utterance.durationMs),
        pcmBytes: utterance.pcmBytes,
        verdict: judgement.verdict,
        reason: judgement.reason,
        endOfSpeechToTranscriptMs,
      },
    } satisfies ExtensionMessage);
  } catch (err) {
    await chrome.runtime.sendMessage({
      type: 'AUDIO_ERROR',
      message: err instanceof Error ? err.message : 'Tab audio transcription error.',
    } satisfies ExtensionMessage);
  }
}

async function startCapture(
  streamId: string,
  serverUrl: string,
  chatId?: string,
): Promise<{ ok: boolean; error?: string }> {
  await stopCapture();

  try {
    // Chrome MV3 tabCapture uses legacy mandatory constraints on getUserMedia.
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    } as unknown as MediaStreamConstraints;

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const context = new AudioContext();
    await context.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet-processor.js'));

    const source = context.createMediaStreamSource(stream);
    // Re-route tab audio to local output so the user still hears the meeting/video.
    source.connect(context.destination);

    const worklet = new AudioWorkletNode(context, 'pcm-capture-processor');
    const buffer = new TabAudioUtteranceBuffer(context.sampleRate);
    const capture: ActiveCapture = {
      stream,
      context,
      source,
      worklet,
      buffer,
      serverUrl,
      chatId,
      seq: 0,
    };

    worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
      const utterance = buffer.pushFrame(event.data, performance.now());
      if (utterance && active === capture) {
        void handleUtterance(capture, utterance);
      }
    };

    source.connect(worklet);
    active = capture;
    return { ok: true };
  } catch (err) {
    await stopCapture();
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to capture tab audio.',
    };
  }
}

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  const msg = raw as ExtensionMessage | undefined;
  if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

  if (msg.type === 'OFFSCREEN_START_AUDIO') {
    void startCapture(msg.streamId, msg.serverUrl, msg.chatId).then(sendResponse);
    return true;
  }
  if (msg.type === 'OFFSCREEN_STOP_AUDIO') {
    void stopCapture().then(() => sendResponse({ ok: true }));
    return true;
  }
});
