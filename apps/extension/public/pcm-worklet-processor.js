// PA-214: AudioWorklet processor for offscreen tab-audio PCM frame tapping.
// Mirrors apps/web/public/pcm-worklet-processor.js so VAD receives identical
// 128-sample Float32 render quanta at the AudioContext's native sample rate.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice());
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
