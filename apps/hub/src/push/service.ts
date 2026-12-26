import webpush from 'web-push';
import type { NativeLiveActivityStreamEvent, PushPayload } from '@pocketagent/protocol';
import type { HubDb } from '../db.js';

export interface HubPushSendContext {
  readonly hostId?: string;
}

export type HubPushDeliveryCounts = { sent: number; pruned: number };
export type HubPushEventListener = (
  payload: PushPayload,
  context?: HubPushSendContext,
) => void | HubPushDeliveryCounts | Promise<void | HubPushDeliveryCounts>;
export type HubLiveActivityEventListener = (
  update: NativeLiveActivityStreamEvent,
  context?: HubPushSendContext,
) => void | Promise<void>;

interface SubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * PA-73: Hub Web Push service.
 *
 * Owns the VAPID keypair for the Hub origin and stores browser push subscriptions.
 * Because the browser visits the Hub as a single origin, it registers one service
 * worker (/sw.js) and one push subscription using the Hub's VAPID key.
 *
 * When any bound backend emits an approval or turn-complete event, the Hub's
 * relay delivers the notification to every subscription stored here.
 */
export class HubPushService {
  private publicKey: string | null = null;
  private enabled = false;
  private readonly listeners = new Set<HubPushEventListener>();
  private readonly liveActivityListeners = new Set<HubLiveActivityEventListener>();

  constructor(
    private readonly db: HubDb,
    private readonly logger?: { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void },
  ) {}

  init(contact: string): void {
    let keys = this.db
      .prepare('SELECT public_key, private_key FROM hub_push_keys WHERE id = 1')
      .get() as { public_key: string; private_key: string } | undefined;

    if (!keys) {
      const generated = webpush.generateVAPIDKeys();
      this.db
        .prepare(
          'INSERT INTO hub_push_keys (id, public_key, private_key, created_at) VALUES (1, ?, ?, ?)',
        )
        .run(generated.publicKey, generated.privateKey, Date.now());
      keys = { public_key: generated.publicKey, private_key: generated.privateKey };
      this.logger?.info({}, 'generated VAPID keys for hub web push');
    }

    try {
      webpush.setVapidDetails(contact, keys.public_key, keys.private_key);
      this.publicKey = keys.public_key;
      this.enabled = true;
    } catch (err) {
      this.logger?.warn({ err }, 'hub web push disabled: invalid VAPID configuration');
      this.enabled = false;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getPublicKey(): string | null {
    return this.publicKey;
  }

  subscribe(subscription: unknown): boolean {
    const parsed = parseSubscription(subscription);
    if (!parsed) return false;
    this.db
      .prepare(
        `INSERT INTO hub_push_subscriptions (endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      )
      .run(parsed.endpoint, parsed.p256dh, parsed.auth, Date.now());
    return true;
  }

  unsubscribe(endpoint: string): void {
    this.db.prepare('DELETE FROM hub_push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM hub_push_subscriptions').get() as {
      c: number;
    };
    return row.c;
  }

  /**
   * PA-337: Subscribe a listener invoked whenever the Hub sends a push
   * notification (used by `NativePushService` to fan out APNs alerts alongside
   * Web Push using the exact same `PushNotificationRelay` stream).
   */
  subscribeEvents(listener: HubPushEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * PA-371: Subscribe to generic Live Activity state transitions relayed from
   * bound backends so Hub `/api/push/events` SSE clients (Android zero-cloud
   * Background Live Connection) receive instant live status updates.
   */
  subscribeLiveActivities(listener: HubLiveActivityEventListener): () => void {
    this.liveActivityListeners.add(listener);
    return () => {
      this.liveActivityListeners.delete(listener);
    };
  }

  emitLiveActivity(update: NativeLiveActivityStreamEvent, context?: HubPushSendContext): void {
    for (const listener of this.liveActivityListeners) {
      try {
        const res = listener(update, context);
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch((err: unknown) => {
            this.logger?.warn({ err }, 'hub live activity listener rejected');
          });
        }
      } catch (err) {
        this.logger?.warn({ err }, 'hub live activity listener threw');
      }
    }
  }

  /** Deliver to every browser subscription, pruning any the push service rejects. */
  async send(
    payload: PushPayload,
    context?: HubPushSendContext,
  ): Promise<{ sent: number; pruned: number }> {
    let sent = 0;
    let pruned = 0;

    const listenerPromises: Promise<void>[] = [];
    for (const listener of this.listeners) {
      try {
        const res = listener(payload, context);
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          listenerPromises.push(
            (res as Promise<void | HubPushDeliveryCounts>)
              .then((counts) => {
                if (counts) {
                  sent += counts.sent;
                  pruned += counts.pruned;
                }
              })
              .catch((err: unknown) => {
                this.logger?.warn({ err }, 'hub push event listener rejected');
              }),
          );
        } else if (res && typeof (res as HubPushDeliveryCounts).sent === 'number') {
          sent += (res as HubPushDeliveryCounts).sent;
          pruned += (res as HubPushDeliveryCounts).pruned;
        }
      } catch (err) {
        this.logger?.warn({ err }, 'hub push event listener threw');
      }
    }

    if (this.enabled) {
      const rows = this.db
        .prepare('SELECT endpoint, p256dh, auth FROM hub_push_subscriptions')
        .all() as SubscriptionRow[];
      if (rows.length > 0) {
        const body = JSON.stringify(payload);
        await Promise.all(
          rows.map(async (row) => {
            try {
              await webpush.sendNotification(
                { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
                body,
                { TTL: 600, urgency: 'high' },
              );
              sent++;
            } catch (err) {
              const status = (err as { statusCode?: number }).statusCode;
              // 404/410 mean the browser dropped the subscription for good.
              if (status === 404 || status === 410) {
                this.unsubscribe(row.endpoint);
                pruned++;
              } else {
                this.logger?.warn({ status }, 'push delivery failed');
              }
            }
          }),
        );
      }
    }

    if (listenerPromises.length > 0) {
      await Promise.all(listenerPromises);
    }

    return { sent, pruned };
  }
}

function parseSubscription(
  value: unknown,
): { endpoint: string; p256dh: string; auth: string } | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const endpoint = record.endpoint;
  const keys = record.keys;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return null;
  if (typeof keys !== 'object' || keys === null) return null;
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  return { endpoint, p256dh, auth };
}
