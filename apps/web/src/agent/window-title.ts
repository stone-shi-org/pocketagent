import type { Route } from '../hooks/useHashRoute.js';
import { isNativeApp, type NativeWindowTitlePayload } from '../native-bridge.js';

/**
 * PA-350: Lightweight registry & formatter for iPad Stage Manager / App Switcher
 * window titles (`UIWindowScene.title` & `UIWindowScene.subtitle`).
 *
 * Strict zero-overhead no-op in regular browsers when `isNativeApp()` is false.
 */

export interface ActiveWindowContext {
  readonly scopeKey: string;
  readonly title: string;
  readonly subtitle?: string | null;
}

let activeContext: ActiveWindowContext | null = null;
const contextListeners = new Set<() => void>();

function notifyContextListeners(): void {
  for (const listener of [...contextListeners]) {
    listener();
  }
}

export function reportActiveWindowContextTitle(context: ActiveWindowContext): void {
  if (!isNativeApp()) return;
  const title = context.title.trim();
  if (!title) return;
  const subtitle = context.subtitle?.trim() || null;
  if (
    activeContext &&
    activeContext.scopeKey === context.scopeKey &&
    activeContext.title === title &&
    (activeContext.subtitle ?? null) === subtitle
  ) {
    return;
  }
  activeContext = { scopeKey: context.scopeKey, title, subtitle };
  notifyContextListeners();
}

export function clearActiveWindowContextTitle(scopeKey: string): void {
  if (!activeContext || activeContext.scopeKey !== scopeKey) return;
  activeContext = null;
  notifyContextListeners();
}

export function getActiveWindowContextTitle(scopeKey: string | null): ActiveWindowContext | null {
  if (!scopeKey || !activeContext || activeContext.scopeKey !== scopeKey) return null;
  return activeContext;
}

export function subscribeActiveWindowContextTitle(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  contextListeners.add(listener);
  return () => {
    contextListeners.delete(listener);
  };
}

export function resetActiveWindowContextTitle(): void {
  activeContext = null;
  contextListeners.clear();
}

export function windowTitleScopeKey(route: Route): string | null {
  switch (route.name) {
    case 'terminal':
      return `session:${route.sessionId}`;
    case 'planner-chat':
      return `planner:${route.chatId}`;
    case 'notes-vault':
    case 'notes-breakout':
    case 'ink-breakout':
      return `notes:${route.vaultId}`;
    default:
      return null;
  }
}

export interface DeriveNativeWindowTitleInput {
  readonly route: Route;
  readonly isHub: boolean;
  readonly hostLabel?: string | null;
  readonly context?: ActiveWindowContext | null;
}

function cleanLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function deriveNativeWindowTitle(
  input: DeriveNativeWindowTitleInput,
): NativeWindowTitlePayload {
  const host = cleanLabel(input.hostLabel);
  const ctxTitle = cleanLabel(input.context?.title);
  const ctxSubtitle = cleanLabel(input.context?.subtitle);

  switch (input.route.name) {
    case 'notes-breakout':
    case 'notes-vault': {
      const noteLabel = ctxTitle;
      const title = noteLabel ? `Notes · ${noteLabel}` : 'Notes';
      const subtitle = host ?? ctxSubtitle ?? undefined;
      return subtitle ? { title, subtitle } : { title };
    }
    case 'ink-breakout': {
      const noteLabel = ctxTitle;
      const title = noteLabel ? `Ink · ${noteLabel}` : 'Ink';
      const subtitle = host ?? ctxSubtitle ?? undefined;
      return subtitle ? { title, subtitle } : { title };
    }
    case 'terminal': {
      const sessionTitle = ctxTitle ?? 'Session';
      const title = host ? `${host} · ${sessionTitle}` : sessionTitle;
      const subtitle = ctxSubtitle ?? undefined;
      return subtitle ? { title, subtitle } : { title };
    }
    case 'planner-chat': {
      const chatTitle = ctxTitle ?? 'Pocket Agent';
      const title = host ? `${host} · ${chatTitle}` : chatTitle;
      return ctxSubtitle ? { title, subtitle: ctxSubtitle } : { title };
    }
    case 'chat':
      return host ? { title: `${host} · Chat` } : { title: 'Chat' };
    case 'compose':
      return host ? { title: `${host} · New Session` } : { title: 'New Session' };
    case 'agents':
      return host ? { title: `${host} · Agents` } : { title: 'Agents' };
    case 'hub-agents':
      return { title: 'Agents', subtitle: 'Hub' };
    case 'hub':
      return { title: 'Hub', subtitle: 'PocketAgent' };
    case 'hub-templates':
    case 'hub-template':
      return { title: 'Templates', subtitle: 'Hub' };
    case 'hub-notes-search':
      return { title: 'Search Notes', subtitle: 'Hub' };
    case 'hub-chats-search':
      return { title: 'Search Chats', subtitle: 'Hub' };
    case 'search-chats':
      return host ? { title: 'Search Chats', subtitle: host } : { title: 'Search Chats' };
    case 'trash':
      return host ? { title: 'Recycle Bin', subtitle: host } : { title: 'Recycle Bin' };
    case 'settings':
      return host ? { title: 'Settings', subtitle: host } : { title: 'Settings' };
    case 'providers':
      return host ? { title: 'Providers', subtitle: host } : { title: 'Providers' };
    case 'cron':
    case 'cron-job':
      return host ? { title: 'Cron Jobs', subtitle: host } : { title: 'Cron Jobs' };
    case 'webhooks':
    case 'webhook':
      return host ? { title: 'Webhooks', subtitle: host } : { title: 'Webhooks' };
    case 'planner':
    case 'planner-agent':
      return host ? { title: 'Pocket Agents', subtitle: host } : { title: 'Pocket Agents' };
    case 'browsers':
    case 'browser':
      return host ? { title: 'Browsers', subtitle: host } : { title: 'Browsers' };
    case 'list':
      if (host) return { title: host, subtitle: 'PocketAgent' };
      return input.isHub ? { title: 'PocketAgent', subtitle: 'All Hosts' } : { title: 'PocketAgent' };
  }
}
