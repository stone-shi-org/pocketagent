/**
 * Re-exported from `@pocketagent/protocol` (PA-216) so `apps/web`,
 * `apps/extension`, and `apps/server` share the exact same utterance harness.
 */
export {
  judgeDictationUtterance,
  judgeUtterance,
  normalizeUtterance,
  type DictationJudgement,
  type HarnessInput,
  type UtteranceJudgement,
  type UtteranceVerdict,
} from '@pocketagent/protocol';
