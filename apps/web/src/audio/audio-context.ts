/**
 * Shared Web Audio context management and iOS Safari autoplay unlocking (PA-54).
 *
 * Mobile Safari requires user gestures (pointerdown, touchstart, click) to transition
 * an AudioContext to the 'running' state. Furthermore, AudioContext playback initiated
 * asynchronously outside a gesture (e.g., when server TTS audio arrives minutes after
 * a prompt was submitted) will remain suspended unless the context was previously
 * unlocked and kept active.
 */

import { nativeBridge } from '../native-bridge.js';

let sharedPlaybackContext: AudioContext | null = null;
let isUnlocked = false;
let nativeAudioLeaseCount = 0;
let removeNativeAudioUnloadListener: (() => void) | null = null;

/**
 * Acquires a ref-counted lease for the native iOS/iPadOS `AVAudioSession`
 * (PA-335). Strict no-op in regular browsers. Keeps `.playAndRecord` active
 * only while at least one voice capture, live-listen, Gemini Live, dictation,
 * or TTS playback session is running.
 */
export function acquireNativeAudioSession(): () => void {
  if (!nativeBridge.capabilities.audioSession) return () => {};
  nativeAudioLeaseCount += 1;
  if (nativeAudioLeaseCount === 1) {
    nativeBridge.setAudioActive(true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onPageHide = (): void => {
        resetNativeAudioSessionLeases();
      };
      window.addEventListener('pagehide', onPageHide);
      removeNativeAudioUnloadListener = () => {
        window.removeEventListener('pagehide', onPageHide);
      };
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    nativeAudioLeaseCount = Math.max(0, nativeAudioLeaseCount - 1);
    if (nativeAudioLeaseCount === 0) {
      removeNativeAudioUnloadListener?.();
      removeNativeAudioUnloadListener = null;
      nativeBridge.setAudioActive(false);
    }
  };
}

/** Releases all active native `AVAudioSession` leases (on pagehide or in tests). */
export function resetNativeAudioSessionLeases(): void {
  removeNativeAudioUnloadListener?.();
  removeNativeAudioUnloadListener = null;
  if (nativeAudioLeaseCount > 0 && nativeBridge.capabilities.audioSession) {
    nativeBridge.setAudioActive(false);
  }
  nativeAudioLeaseCount = 0;
}

/**
 * Returns the shared AudioContext for audio playback (TTS, Gemini Live, etc.).
 * Recreates the context if closed or missing.
 */
export function getSharedAudioContext(): AudioContext {
  if (typeof AudioContext === 'undefined') {
    throw new Error('AudioContext is not supported in this environment.');
  }
  if (
    !sharedPlaybackContext ||
    sharedPlaybackContext.state === 'closed' ||
    (typeof AudioContext !== 'undefined' && sharedPlaybackContext.constructor !== AudioContext)
  ) {
    sharedPlaybackContext = new AudioContext();
    isUnlocked = false;
  }
  return sharedPlaybackContext;
}

/**
 * Unlocks the given AudioContext (or the shared one) within a user gesture.
 * If suspended, calls resume() and plays a 1-sample silent buffer to ensure Mobile Safari's
 * audio engine marks the context as user-activated for future asynchronous playback.
 */
export async function unlockAudioContext(ctx?: AudioContext): Promise<boolean> {
  let context: AudioContext;
  try {
    context = ctx ?? getSharedAudioContext();
  } catch {
    return false;
  }

  if (context.state === 'running' && isUnlocked) {
    return true;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }
    // Playing a tiny silent buffer is the canonical iOS Web Audio unlock trigger.
    const buffer = context.createBuffer(1, 1, 22050);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(0);
    isUnlocked = true;
    return true;
  } catch {
    return false;
  }
}

/**
 * Attaches passive gesture listeners to the window so any touch, pointer,
 * or key event unlocks and keeps the shared playback AudioContext running.
 */
let registeredListenerCount = 0;
let removeGlobalListeners: (() => void) | null = null;

export function registerAudioUnlockListeners(): () => void {
  if (typeof window === 'undefined') return () => {};

  registeredListenerCount++;
  if (registeredListenerCount === 1) {
    const events = ['pointerdown', 'touchstart', 'keydown'] as const;
    const onGesture = () => {
      try {
        const ctx = getSharedAudioContext();
        if (ctx.state === 'suspended' || !isUnlocked) {
          void unlockAudioContext(ctx);
        }
      } catch {
        // AudioContext unavailable
      }
    };

    for (const ev of events) {
      window.addEventListener(ev, onGesture, { capture: true, passive: true });
    }

    removeGlobalListeners = () => {
      for (const ev of events) {
        window.removeEventListener(ev, onGesture, { capture: true });
      }
    };
  }

  return () => {
    registeredListenerCount = Math.max(0, registeredListenerCount - 1);
    if (registeredListenerCount === 0 && removeGlobalListeners) {
      removeGlobalListeners();
      removeGlobalListeners = null;
    }
  };
}

/**
 * Resets the shared playback AudioContext. Primarily for testing.
 */
export function resetSharedAudioContext(): void {
  resetNativeAudioSessionLeases();
  if (sharedPlaybackContext && sharedPlaybackContext.state !== 'closed') {
    void sharedPlaybackContext.close().catch(() => {});
  }
  sharedPlaybackContext = null;
  isUnlocked = false;
}

const modulePromisesByContext = new WeakMap<AudioContext, Map<string, Promise<void>>>();

/**
 * Ensures an AudioWorklet processor module is only loaded once per AudioContext.
 * Re-registering the same processor name on the same AudioWorkletGlobalScope throws
 * a NotSupportedError in the Web Audio API specification.
 */
export async function ensureAudioWorkletModule(context: AudioContext, url: string): Promise<void> {
  let moduleMap = modulePromisesByContext.get(context);
  if (!moduleMap) {
    moduleMap = new Map<string, Promise<void>>();
    modulePromisesByContext.set(context, moduleMap);
  }
  const existing = moduleMap.get(url);
  if (existing) {
    return existing;
  }
  const promise = context.audioWorklet.addModule(url).catch((err) => {
    moduleMap?.delete(url);
    throw err;
  });
  moduleMap.set(url, promise);
  return promise;
}

