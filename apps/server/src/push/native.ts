import {
  NativePushService,
  type ApnsConfig,
  type NativePushServiceOptions,
} from '@pocketagent/node-kit';
import type { Db } from '../db/index.js';
import type { PushService } from './index.js';

export { NativePushService };

export function createServerNativePush(
  db: Db,
  config: ApnsConfig | null | undefined,
  options: NativePushServiceOptions = {},
): NativePushService {
  return new NativePushService(db, config ?? null, options);
}

/**
 * PA-337: Reuse `PushService.subscribeEvents` so every notification path
 * (coding approvals, planner approvals, turn complete, idle, CI build watch,
 * test pushes) fans out automatically to registered native APNs devices without
 * duplicate wiring at call sites.
 */
export function wireServerNativePush(
  push: PushService,
  nativePush: NativePushService,
): () => void {
  return push.subscribeEvents(async (payload) => {
    const [alertCounts] = await Promise.all([
      nativePush.send(payload),
      nativePush.sendLiveActivityForEvent(payload),
    ]);
    return alertCounts;
  });
}
