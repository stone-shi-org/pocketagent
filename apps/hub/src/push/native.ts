import {
  NativePushService,
  type ApnsConfig,
  type NativePushServiceOptions,
} from '@pocketagent/node-kit';
import type { HubDb } from '../db.js';
import type { HubPushService } from './service.js';

export { NativePushService };

export function createHubNativePush(
  db: HubDb,
  config: ApnsConfig | null | undefined,
  options: NativePushServiceOptions = {},
): NativePushService {
  return new NativePushService(db, config ?? null, options);
}

/**
 * PA-337: Wire Hub native APNs delivery onto `HubPushService.subscribeEvents`
 * so `PushNotificationRelay` fan-out reaches registered iOS/iPadOS devices with
 * zero duplicate SSE wiring on bound backends.
 */
export function wireHubNativePush(
  push: HubPushService,
  nativePush: NativePushService,
): () => void {
  return push.subscribeEvents(async (payload, context) => {
    const [alertCounts] = await Promise.all([
      nativePush.send(payload, context),
      nativePush.sendLiveActivityForEvent(payload, context),
    ]);
    return alertCounts;
  });
}
