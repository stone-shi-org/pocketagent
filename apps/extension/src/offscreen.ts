import type { PageWatchSpeaker } from '@pocketagent/protocol';
import { PAGE_WATCH_SPEECH_VAD_OPTIONS, TabAudioUtteranceBuffer } from './audio-pipeline.js';
import type { ExtensionMessage } from './messages.js';

/**
 * PA-214 / PA-216 / PA-217 (Page Watch): offscreen document for speech capture.
 *
 * - Captures one or more watched tabs' audio streams via `chrome.tabCapture`
 *   (`chromeMediaSource: 'tab'`) and immediately re-routes each to
 *   `AudioContext.destination` so NO tab is muted for the user.
 * - Optionally captures the local microphone in the same offscreen document
 *   (NEVER routed to `AudioContext.destination`, preventing local echo).
 * - Runs the shared `@pocketagent/protocol` `SpeechEndpointer` (via
 *   `TabAudioUtteranceBuffer`, 500ms default hangover) + 16kHz mono PCM16
 *   encoder on each source independently:
 *     - `tab-audio` -> speaker `'other'`, tagged with its `tabId`
 *     - `mic`       -> speaker `'user'`
 * - Forwards endpointed utterances to the service worker, which uploads them
 *   to `POST /api/page-watch/:id/audio` using the paired `pax_` bearer token.
 *
 * Invariant: audio bytes and transcript text are NEVER stored or logged.
 */

interface AudioChannel {
  sourceKind: 'tab-audio' | 'mic';
  speaker: PageWatchSpeaker;
  tabId?: number;
  stream: MediaStream;
  sourceNode: MediaStreamAudioSourceNode;
  worklet: AudioWorkletNode;
  buffer: TabAudioUtteranceBuffer;
  routedToDestination: boolean;
}

interface OffscreenSession {
  context: AudioContext;
  tabChannels: Map<number, AudioChannel>;
  micChannel: AudioChannel | null;
  hangoverMs: number;
}

let session: OffscreenSession | null = null;

function teardownChannel(channel: AudioChannel | null | undefined): void {
  if (!channel) return;
  try {
    channel.worklet.port.onmessage = null;
    channel.worklet.port.close();
  } catch {
    // already closed
  }
  try {
    channel.worklet.disconnect();
  } catch {
    // ignore
  }
  try {
    channel.sourceNode.disconnect();
  } catch {
    // ignore
  }
  channel.buffer.reset();
  for (const track of channel.stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

async function ensureAudioContext(hangoverMs: number): Promise<OffscreenSession> {
  if (session) {
    session.hangoverMs = hangoverMs;
    if (session.context.state === 'suspended') {
      await session.context.resume().catch(() => {});
    }
    return session;
  }
  const context = new AudioContext();
  await context.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet-processor.js'));
  session = {
    context,
    tabChannels: new Map(),
    micChannel: null,
    hangoverMs,
  };
  return session;
}

function wireChannel(
  activeSession: OffscreenSession,
  stream: MediaStream,
  sourceKind: 'tab-audio' | 'mic',
  routeToDestination: boolean,
  tabId?: number,
): AudioChannel {
  const speaker: PageWatchSpeaker = sourceKind === 'mic' ? 'user' : 'other';
  const sourceNode = activeSession.context.createMediaStreamSource(stream);
  if (routeToDestination) {
    // Chrome mutes a captured tab unless the MediaStreamAudioSourceNode is
    // connected to `AudioContext.destination`. Mic is NEVER routed here.
    sourceNode.connect(activeSession.context.destination);
  }
  const worklet = new AudioWorkletNode(activeSession.context, 'pcm-capture-processor');
  const buffer = new TabAudioUtteranceBuffer(activeSession.context.sampleRate, {
    hangoverMs: activeSession.hangoverMs,
  });

  const channel: AudioChannel = {
    sourceKind,
    speaker,
    ...(tabId !== undefined ? { tabId } : {}),
    stream,
    sourceNode,
    worklet,
    buffer,
    routedToDestination: routeToDestination,
  };

  worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
    if (!session) return;
    if (sourceKind === 'tab-audio' && (tabId === undefined || session.tabChannels.get(tabId) !== channel)) return;
    if (sourceKind === 'mic' && session.micChannel !== channel) return;

    const utterance = buffer.pushFrame(event.data, performance.now(), Date.now());
    if (!utterance) return;

    void chrome.runtime
      .sendMessage({
        type: 'OFFSCREEN_AUDIO_UTTERANCE',
        source: sourceKind,
        speaker,
        ...(tabId !== undefined ? { tabId } : {}),
        audioBase64: utterance.audioBase64,
        pcmBytes: utterance.pcmBytes,
        durationMs: utterance.durationMs,
        voicedMs: utterance.voicedMs,
        speechEndedAtMs: utterance.speechEndedAtMs,
      } satisfies ExtensionMessage)
      .catch(() => {
        // Service worker may have already stopped capture.
      });
  };

  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (!session) return;
      if (sourceKind === 'tab-audio' && tabId !== undefined && session.tabChannels.get(tabId) === channel) {
        teardownChannel(channel);
        session.tabChannels.delete(tabId);
        if (session.tabChannels.size === 0 && !session.micChannel) {
          void stopAllCapture();
        }
        void chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_TRACK_ENDED',
            source: 'tab-audio',
            tabId,
          } satisfies ExtensionMessage)
          .catch(() => {});
      } else if (sourceKind === 'mic' && session.micChannel === channel) {
        teardownChannel(channel);
        session.micChannel = null;
        if (session.tabChannels.size === 0) {
          void stopAllCapture();
        }
        void chrome.runtime
          .sendMessage({ type: 'OFFSCREEN_TRACK_ENDED', source: 'mic' } satisfies ExtensionMessage)
          .catch(() => {});
      }
    });
  }

  sourceNode.connect(worklet);
  return channel;
}

async function stopAllCapture(): Promise<void> {
  if (!session) return;
  const current = session;
  session = null;
  for (const ch of current.tabChannels.values()) {
    teardownChannel(ch);
  }
  current.tabChannels.clear();
  teardownChannel(current.micChannel);
  await current.context.close().catch(() => {});
}

async function stopSingleTabCapture(tabId: number): Promise<void> {
  if (!session) return;
  const ch = session.tabChannels.get(tabId);
  if (ch) {
    teardownChannel(ch);
    session.tabChannels.delete(tabId);
  }
  if (session.tabChannels.size === 0 && !session.micChannel) {
    await stopAllCapture();
  }
}

async function setMicEnabled(
  enabled: boolean,
  hangoverMs = PAGE_WATCH_SPEECH_VAD_OPTIONS.hangoverMs,
): Promise<{ ok: boolean; micEnabled: boolean; error?: string }> {
  if (!enabled) {
    if (session?.micChannel) {
      teardownChannel(session.micChannel);
      session.micChannel = null;
      if (session.tabChannels.size === 0) {
        await stopAllCapture();
      }
    }
    return { ok: true, micEnabled: false };
  }

  try {
    const activeSession = await ensureAudioContext(hangoverMs);
    if (activeSession.micChannel) {
      return { ok: true, micEnabled: true };
    }
    const micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    activeSession.micChannel = wireChannel(activeSession, micStream, 'mic', false);
    return { ok: true, micEnabled: true };
  } catch (err) {
    return {
      ok: false,
      micEnabled: false,
      error: err instanceof Error ? err.message : 'Unable to access microphone.',
    };
  }
}

async function startTabCapture(
  streamId: string,
  tabId: number,
  includeMic: boolean,
  hangoverMs = PAGE_WATCH_SPEECH_VAD_OPTIONS.hangoverMs,
): Promise<{ ok: boolean; micEnabled?: boolean; error?: string }> {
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

    const tabStream = await navigator.mediaDevices.getUserMedia(constraints);
    const activeSession = await ensureAudioContext(hangoverMs);

    // Replace only this tab's existing channel (keeping sibling watched tabs alive).
    const prev = activeSession.tabChannels.get(tabId);
    if (prev) teardownChannel(prev);

    // Re-route tab audio to `context.destination` so the user still hears the tab.
    activeSession.tabChannels.set(
      tabId,
      wireChannel(activeSession, tabStream, 'tab-audio', true, tabId),
    );

    let micEnabled = activeSession.micChannel !== null;
    if (includeMic && !micEnabled) {
      const micResult = await setMicEnabled(true, hangoverMs);
      micEnabled = micResult.micEnabled;
      if (!micResult.ok && micResult.error) {
        await chrome.runtime
          .sendMessage({
            type: 'AUDIO_ERROR',
            message: `Tab audio started, but microphone failed: ${micResult.error}`,
          } satisfies ExtensionMessage)
          .catch(() => {});
      }
    }

    return { ok: true, micEnabled };
  } catch (err) {
    if (session && session.tabChannels.size === 0 && !session.micChannel) {
      await stopAllCapture();
    }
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
    void startTabCapture(msg.streamId, msg.tabId, msg.includeMic === true, msg.hangoverMs).then(sendResponse);
    return true;
  }
  if (msg.type === 'OFFSCREEN_STOP_TAB_AUDIO') {
    void stopSingleTabCapture(msg.tabId).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'OFFSCREEN_SET_MIC') {
    void setMicEnabled(msg.enabled, msg.hangoverMs).then(sendResponse);
    return true;
  }
  if (msg.type === 'OFFSCREEN_STOP_AUDIO') {
    void stopAllCapture().then(() => sendResponse({ ok: true }));
    return true;
  }
});
