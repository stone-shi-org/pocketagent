/**
 * Re-exported from `@pocketagent/protocol` (PA-216) so `apps/web` and
 * `apps/extension` share the exact same pure PCM resampling/encoding helpers.
 */
export {
  base64ToInt16Array,
  floatTo16BitPcm,
  int16ArrayToBase64,
  int16ToFloat32,
  resampleLinear,
} from '@pocketagent/protocol';
