/**
 * Re-exported from `@pocketagent/protocol` (PA-216) so `apps/web` live-listen
 * and `apps/extension` Page Watch share the exact same VAD endpointer module
 * instead of maintaining diverging copies.
 */
export {
  DEFAULT_VAD_OPTIONS,
  NOTE_DICTATION_VAD_OPTIONS,
  PAGE_WATCH_SPEECH_VAD_OPTIONS,
  SpeechEndpointer,
  rms,
  vadOptionsForSensitivity,
  type VadOptions,
  type VadTransition,
} from '@pocketagent/protocol';
