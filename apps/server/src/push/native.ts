import {
  NativePushService,
  type ApnsConfig,
  type NativePushServiceOptions,
} from '@pocketagent/node-kit';
import { isTerminalStatus } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { SessionManager } from '../sessions/manager.js';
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
 * PA-337 / PA-338: Reuse `PushService.subscribeEvents` so every notification path
 * (coding approvals, planner approvals, turn complete, idle, CI build watch,
 * test pushes) fans out automatically to registered native APNs devices, and also
 * subscribe to `PushService.subscribeLiveActivities` so non-notifying state
 * transitions reach registered Live Activities (deduplicated inside `NativePushService`).
 */
export function wireServerNativePush(
  push: PushService,
  nativePush: NativePushService,
): () => void {
  const unwireAlerts = push.subscribeEvents(async (payload) => {
    const [alertCounts] = await Promise.all([
      nativePush.send(payload),
      nativePush.sendLiveActivityForEvent(payload),
    ]);
    return alertCounts;
  });
  const unwireLive = push.subscribeLiveActivities(async (update) => {
    await nativePush.sendLiveActivityUpdate(update);
  });
  return () => {
    unwireAlerts();
    unwireLive();
  };
}

/**
 * PA-338: Emits generic Live Activity state transitions directly from backend
 * session and Pocket Agent lifecycle hooks — independent of Web Push notification
 * rules (attached client count, approval delay timer, or MCP-only chat scoping).
 *
 * Updates flow through `push.emitLiveActivity(...)` to both standalone
 * `NativePushService` and any connected Hub over `GET /api/push/events`
 * (`event: live-activity`).
 */
export function wireServerLiveActivityLifecycle(deps: {
  readonly sessions: SessionManager;
  readonly plannerChats: PlannerChatService;
  readonly push: PushService;
}): () => void {
  const { sessions, plannerChats, push } = deps;

  const unwirePerm = sessions.onSessionPermissionChange((sessionId, pendingCount) => {
    if (pendingCount > 0) {
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: sessionId,
        phase: 'waiting_approval',
        pendingApprovals: pendingCount,
      });
      return;
    }
    const info = sessions.find(sessionId);
    if (info && !isTerminalStatus(info.status) && info.busy) {
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: sessionId,
        phase: 'running',
        pendingApprovals: 0,
        ...(info.busySince != null ? { startedAtMs: info.busySince } : {}),
      });
    } else if (info && !isTerminalStatus(info.status)) {
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: sessionId,
        phase: 'idle',
        pendingApprovals: 0,
      });
    }
  });

  const unwireTurn = sessions.onSessionTurnComplete((sessionId) => {
    push.emitLiveActivity({
      activityKind: 'agent',
      targetId: sessionId,
      phase: 'completed',
      pendingApprovals: 0,
    });
  });

  const unwireExit = sessions.onSessionExit((sessionId) => {
    push.emitLiveActivity({
      activityKind: 'agent',
      targetId: sessionId,
      phase: 'completed',
      pendingApprovals: 0,
    });
  });

  const pendingBrowserHelpChats = new Set<string>();

  const unwirePlanner = plannerChats.observeAll((chatId, event) => {
    if (event.kind === 'permission_request') {
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: chatId,
        phase: 'waiting_approval',
        pendingApprovals: 1,
      });
      return;
    }
    if (event.kind === 'browser_help_request') {
      pendingBrowserHelpChats.add(chatId);
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: chatId,
        phase: 'waiting_approval',
        pendingApprovals: 1,
        labelKind: 'browser-help',
      });
      return;
    }
    if (event.kind === 'permission_resolved') {
      const chat = plannerChats.get(chatId);
      if (chat && chat.busy && !chat.awaitingApproval) {
        push.emitLiveActivity({
          activityKind: 'agent',
          targetId: chatId,
          phase: 'running',
          pendingApprovals: 0,
        });
      }
      return;
    }
    if (event.kind === 'browser_help_resolved') {
      pendingBrowserHelpChats.delete(chatId);
      const chat = plannerChats.get(chatId);
      if (!chat?.awaitingApproval) {
        push.emitLiveActivity({
          activityKind: 'agent',
          targetId: chatId,
          phase: chat && chat.busy ? 'running' : 'idle',
          pendingApprovals: 0,
          labelKind: 'browser-help',
        });
      }
      return;
    }
    if (event.kind === 'turn_complete') {
      const hadBrowserHelp = pendingBrowserHelpChats.delete(chatId);
      const phase = event.isError
        ? 'failed'
        : event.stopReason === 'interrupted'
          ? 'cancelled'
          : 'completed';
      push.emitLiveActivity({
        activityKind: 'agent',
        targetId: chatId,
        phase,
        pendingApprovals: 0,
        ...(hadBrowserHelp ? { labelKind: 'browser-help' as const } : {}),
      });
    }
  });

  return () => {
    unwirePerm();
    unwireTurn();
    unwireExit();
    unwirePlanner();
  };
}
