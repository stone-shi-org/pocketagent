/**
 * Pure PCM helpers shared across PocketAgent's web voice capture
 * (`apps/web/src/audio`) and Page Watch extension (`apps/extension`)
 * (PA-20 / PA-216).
 */

const base64Host = globalThis as unknown as {
  btoa: (data: string) => string;
  atob: (data: string) => string;
};

/**
 * Linear-interpolation resample to `live-stt`'s required 16kHz.
 */
export function resampleLinear(input: Float32Array, inputRate: number, outputRate: number): Float32Array {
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

/**
 * Float32 samples in `[-1, 1]` to signed 16-bit PCM, clamped rather than wrapped.
 */
export function floatTo16BitPcm(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i]!));
    output[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return output;
}

/**
 * Base64-encodes raw PCM16 samples in chunks so `String.fromCharCode` never
 * overflows the call stack on long utterances.
 */
export function int16ArrayToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return base64Host.btoa(binary);
}

/**
 * Playback-side inverse of `int16ArrayToBase64` — decodes base64 PCM16 back
 * into an `Int16Array`.
 */
export function base64ToInt16Array(base64: string): Int16Array {
  const binary = base64Host.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

/**
 * Signed 16-bit PCM back to Float32 `[-1, 1]` using the exact two-sided inverse
 * of `floatTo16BitPcm`.
 */
export function int16ToFloat32(samples: Int16Array): Float32Array {
  const output = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    output[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return output;
}
