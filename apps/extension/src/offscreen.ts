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

export interface OffscreenMediaTrackLike {
  stop(): void;
  addEventListener(type: 'ended', listener: () => void): void;
}

export interface OffscreenMediaStreamLike {
  getTracks(): OffscreenMediaTrackLike[];
  getAudioTracks(): OffscreenMediaTrackLike[];
}

export interface OffscreenSourceNodeLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface OffscreenWorkletPortLike {
  onmessage: ((event: MessageEvent<Float32Array>) => void) | null;
  close(): void;
}

export interface OffscreenWorkletNodeLike {
  port: OffscreenWorkletPortLike;
  disconnect(): void;
}

export interface OffscreenAudioContextLike {
  readonly state: string;
  readonly sampleRate: number;
  readonly destination: unknown;
  readonly audioWorklet: {
    addModule(moduleURL: string): Promise<void>;
  };
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: OffscreenMediaStreamLike): OffscreenSourceNodeLike;
}

export interface OffscreenCaptureEnv {
  getUserMedia(constraints: MediaStreamConstraints): Promise<OffscreenMediaStreamLike>;
  createAudioContext(): OffscreenAudioContextLike;
  createWorkletNode(context: OffscreenAudioContextLike, processorName: string): OffscreenWorkletNodeLike;
  getRuntimeUrl(path: string): string;
  sendMessage(message: ExtensionMessage): Promise<unknown>;
  perfNow?: () => number;
  now?: () => number;
}

export interface OffscreenCaptureState {
  ok: true;
  activeTabIds: number[];
  micEnabled: boolean;
  hasContext: boolean;
}

interface AudioChannel {
  sourceKind: 'tab-audio' | 'mic';
  speaker: PageWatchSpeaker;
  tabId?: number;
  stream: OffscreenMediaStreamLike;
  sourceNode: OffscreenSourceNodeLike;
  worklet: OffscreenWorkletNodeLike;
  buffer: TabAudioUtteranceBuffer;
  routedToDestination: boolean;
}

interface OffscreenSession {
  context: OffscreenAudioContextLike;
  tabChannels: Map<number, AudioChannel>;
  micChannel: AudioChannel | null;
  hangoverMs: number;
}

function stopStreamTracks(stream: OffscreenMediaStreamLike | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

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
  stopStreamTracks(channel.stream);
}

export class OffscreenAudioController {
  private session: OffscreenSession | null = null;

  constructor(private readonly env: OffscreenCaptureEnv) {}

  getState(): OffscreenCaptureState {
    if (!this.session) {
      return { ok: true, activeTabIds: [], micEnabled: false, hasContext: false };
    }
    return {
      ok: true,
      activeTabIds: [...this.session.tabChannels.keys()],
      micEnabled: this.session.micChannel !== null,
      hasContext: true,
    };
  }

  private async ensureAudioContext(hangoverMs: number): Promise<OffscreenSession> {
    if (this.session) {
      this.session.hangoverMs = hangoverMs;
      if (this.session.context.state === 'suspended') {
        await this.session.context.resume().catch(() => {});
      }
      return this.session;
    }
    const context = this.env.createAudioContext();
    try {
      await context.audioWorklet.addModule(this.env.getRuntimeUrl('pcm-worklet-processor.js'));
    } catch (err) {
      // Close the newly created AudioContext if worklet registration fails so it never leaks.
      await context.close().catch(() => {});
      throw err;
    }
    this.session = {
      context,
      tabChannels: new Map(),
      micChannel: null,
      hangoverMs,
    };
    return this.session;
  }

  private wireChannel(
    activeSession: OffscreenSession,
    stream: OffscreenMediaStreamLike,
    sourceKind: 'tab-audio' | 'mic',
    routeToDestination: boolean,
    tabId?: number,
  ): AudioChannel {
    const speaker: PageWatchSpeaker = sourceKind === 'mic' ? 'user' : 'other';
    let sourceNode: OffscreenSourceNodeLike | null = null;
    let worklet: OffscreenWorkletNodeLike | null = null;

    try {
      sourceNode = activeSession.context.createMediaStreamSource(stream);
      if (routeToDestination) {
        // Chrome mutes a captured tab unless the MediaStreamAudioSourceNode is
        // connected to `AudioContext.destination`. Mic is NEVER routed here.
        sourceNode.connect(activeSession.context.destination);
      }
      worklet = this.env.createWorkletNode(activeSession.context, 'pcm-capture-processor');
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
        if (!this.session) return;
        if (sourceKind === 'tab-audio' && (tabId === undefined || this.session.tabChannels.get(tabId) !== channel)) {
          return;
        }
        if (sourceKind === 'mic' && this.session.micChannel !== channel) return;

        const perfNow = this.env.perfNow ? this.env.perfNow() : performance.now();
        const wallNow = this.env.now ? this.env.now() : Date.now();
        const utterance = buffer.pushFrame(event.data, perfNow, wallNow);
        if (!utterance) return;

        void this.env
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
          .then((res) => {
            if (res && typeof res === 'object' && (res as { stopCapture?: boolean }).stopCapture) {
              void this.stopAllCapture();
            }
          })
          .catch(() => {
            // Service worker may have already stopped capture.
          });
      };

      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (!this.session) return;
          if (sourceKind === 'tab-audio' && tabId !== undefined && this.session.tabChannels.get(tabId) === channel) {
            teardownChannel(channel);
            this.session.tabChannels.delete(tabId);
            if (this.session.tabChannels.size === 0 && !this.session.micChannel) {
              void this.stopAllCapture();
            }
            void this.env
              .sendMessage({
                type: 'OFFSCREEN_TRACK_ENDED',
                source: 'tab-audio',
                tabId,
              } satisfies ExtensionMessage)
              .catch(() => {});
          } else if (sourceKind === 'mic' && this.session.micChannel === channel) {
            teardownChannel(channel);
            this.session.micChannel = null;
            if (this.session.tabChannels.size === 0) {
              void this.stopAllCapture();
            }
            void this.env
              .sendMessage({ type: 'OFFSCREEN_TRACK_ENDED', source: 'mic' } satisfies ExtensionMessage)
              .catch(() => {});
          }
        });
      }

      sourceNode.connect(worklet);
      return channel;
    } catch (err) {
      if (worklet) {
        try {
          worklet.port.onmessage = null;
          worklet.port.close();
        } catch {
          // ignore
        }
        try {
          worklet.disconnect();
        } catch {
          // ignore
        }
      }
      if (sourceNode) {
        try {
          sourceNode.disconnect();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  async stopAllCapture(): Promise<void> {
    if (!this.session) return;
    const current = this.session;
    this.session = null;
    for (const ch of current.tabChannels.values()) {
      teardownChannel(ch);
    }
    current.tabChannels.clear();
    teardownChannel(current.micChannel);
    current.micChannel = null;
    await current.context.close().catch(() => {});
  }

  async stopSingleTabCapture(tabId: number): Promise<void> {
    if (!this.session) return;
    const ch = this.session.tabChannels.get(tabId);
    if (ch) {
      teardownChannel(ch);
      this.session.tabChannels.delete(tabId);
    }
    if (this.session.tabChannels.size === 0 && !this.session.micChannel) {
      await this.stopAllCapture();
    }
  }

  async setMicEnabled(
    enabled: boolean,
    hangoverMs = PAGE_WATCH_SPEECH_VAD_OPTIONS.hangoverMs,
  ): Promise<{ ok: boolean; micEnabled: boolean; error?: string }> {
    if (!enabled) {
      if (this.session?.micChannel) {
        teardownChannel(this.session.micChannel);
        this.session.micChannel = null;
        if (this.session.tabChannels.size === 0) {
          await this.stopAllCapture();
        }
      }
      return { ok: true, micEnabled: false };
    }

    let micStream: OffscreenMediaStreamLike | null = null;
    try {
      const activeSession = await this.ensureAudioContext(hangoverMs);
      if (activeSession.micChannel) {
        return { ok: true, micEnabled: true };
      }
      micStream = await this.env.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (this.session !== activeSession) {
        stopStreamTracks(micStream);
        micStream = null;
        return { ok: false, micEnabled: false, error: 'Audio capture session was stopped.' };
      }
      activeSession.micChannel = this.wireChannel(activeSession, micStream, 'mic', false);
      micStream = null;
      return { ok: true, micEnabled: true };
    } catch (err) {
      stopStreamTracks(micStream);
      if (this.session && this.session.tabChannels.size === 0 && !this.session.micChannel) {
        await this.stopAllCapture();
      }
      return {
        ok: false,
        micEnabled: false,
        error: err instanceof Error ? err.message : 'Unable to access microphone.',
      };
    }
  }

  async startTabCapture(
    streamId: string,
    tabId: number,
    includeMic: boolean,
    hangoverMs = PAGE_WATCH_SPEECH_VAD_OPTIONS.hangoverMs,
  ): Promise<{ ok: boolean; micEnabled?: boolean; error?: string }> {
    let tabStream: OffscreenMediaStreamLike | null = null;
    let wiredTabChannel: AudioChannel | null = null;
    let startedMicInCall = false;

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

      tabStream = await this.env.getUserMedia(constraints);
      const activeSession = await this.ensureAudioContext(hangoverMs);

      // Wire the new channel before replacing any prior channel for this tab so
      // a setup failure leaves sibling channels intact while the catch stops
      // `tabStream`'s tracks cleanly.
      const nextChannel = this.wireChannel(activeSession, tabStream, 'tab-audio', true, tabId);
      tabStream = null; // now owned by nextChannel

      // Replace only this tab's existing channel (keeping sibling watched tabs alive).
      const prev = activeSession.tabChannels.get(tabId);
      if (prev) teardownChannel(prev);

      // Re-route tab audio to `context.destination` so the user still hears the tab.
      activeSession.tabChannels.set(tabId, nextChannel);
      wiredTabChannel = nextChannel;

      let micEnabled = activeSession.micChannel !== null;
      if (includeMic && !micEnabled) {
        const micResult = await this.setMicEnabled(true, hangoverMs);
        micEnabled = micResult.micEnabled;
        if (micEnabled) {
          startedMicInCall = true;
        }
        if (!micResult.ok && micResult.error) {
          await this.env
            .sendMessage({
              type: 'AUDIO_ERROR',
              message: `Tab audio started, but microphone failed: ${micResult.error}`,
            } satisfies ExtensionMessage)
            .catch(() => {});
        }
      }

      return { ok: true, micEnabled };
    } catch (err) {
      stopStreamTracks(tabStream);
      if (wiredTabChannel) {
        teardownChannel(wiredTabChannel);
        if (this.session?.tabChannels.get(tabId) === wiredTabChannel) {
          this.session.tabChannels.delete(tabId);
        }
      }
      if (startedMicInCall && this.session?.micChannel) {
        teardownChannel(this.session.micChannel);
        this.session.micChannel = null;
      }
      if (this.session && this.session.tabChannels.size === 0 && !this.session.micChannel) {
        await this.stopAllCapture();
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to capture tab audio.',
      };
    }
  }
}

function createDefaultOffscreenEnv(chromeApi: typeof chrome): OffscreenCaptureEnv {
  return {
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createAudioContext: () => new AudioContext() as unknown as OffscreenAudioContextLike,
    createWorkletNode: (context, processorName) =>
      new AudioWorkletNode(
        context as unknown as BaseAudioContext,
        processorName,
      ) as unknown as OffscreenWorkletNodeLike,
    getRuntimeUrl: (path) => chromeApi.runtime.getURL(path),
    sendMessage: (message: ExtensionMessage) => chromeApi.runtime.sendMessage(message),
  };
}

export function registerOffscreenDocument(
  chromeApi: typeof chrome = chrome,
  env?: OffscreenCaptureEnv,
): OffscreenAudioController {
  const controller = new OffscreenAudioController(env ?? createDefaultOffscreenEnv(chromeApi));

  chromeApi.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as ExtensionMessage | undefined;
    if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

    if (msg.type === 'OFFSCREEN_START_AUDIO') {
      void controller
        .startTabCapture(msg.streamId, msg.tabId, msg.includeMic === true, msg.hangoverMs)
        .then(sendResponse);
      return true;
    }
    if (msg.type === 'OFFSCREEN_STOP_TAB_AUDIO') {
      void controller.stopSingleTabCapture(msg.tabId).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'OFFSCREEN_SET_MIC') {
      void controller.setMicEnabled(msg.enabled, msg.hangoverMs).then(sendResponse);
      return true;
    }
    if (msg.type === 'OFFSCREEN_STOP_AUDIO') {
      void controller.stopAllCapture().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'OFFSCREEN_GET_STATE') {
      sendResponse(controller.getState());
      return false;
    }
  });

  return controller;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  registerOffscreenDocument(chrome);
}
