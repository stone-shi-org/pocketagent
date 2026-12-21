import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CiDockSummary } from '../agent/ci-dock.js';
import {
  chatDotState,
  isScheduledPlannerChat,
  plannerChatDotLabel,
  plannerChatDotState,
  plannerChatSummaryDot,
  type AgentStatusCounts,
  type ChatDotState,
  type NoteVaultInfo,
  type PlannerChat,
} from '@pocketagent/protocol';
import type { Route } from '../hooks/useHashRoute.js';
import type { HostRecord } from '../hosts/host-status.js';
import type { HostFleet } from '../hosts/useHostFleet.js';
import {
  clampFloatingSidebarPos,
  FLOATING_SIDEBAR_FALLBACK_HEIGHT,
  FLOATING_SIDEBAR_IDLE_MS,
  FLOATING_SIDEBAR_MARGIN,
  FLOATING_SIDEBAR_WIDTH,
  loadFloatingSidebarPos,
  saveFloatingSidebarPos,
  type FloatingSidebarPos,
} from '../agent/floating-sidebar-pref.js';
import { DRAG_CLICK_THRESHOLD, moveFromDrag } from '../notes/floating-panel.js';
import { AgentLivePill } from './AgentLiveDock.js';
import { ChatStatusDot } from './ChatStatusDot.js';
import { Icon } from './Icon.js';
import { allChats } from './ProjectList.js';

interface Props {
  hubView: boolean;
  route: Route;
  here: string;
  hosts: readonly HostRecord[];
  visible: readonly HostRecord[];
  singleHost: boolean;
  showRail: boolean;
  fleet: Pick<HostFleet, 'stateFor' | 'plannerFor' | 'vaultsFor'>;
  onExpandSidebar: () => void;
  onCompose: (hostId: string) => void;
  onNewShell: (hostId: string) => void;
  onOpenAgents: (hostId: string) => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
  onOpenPlannerChat: (hostId: string, chatId: string) => void;
  onOpenVaultTitle: (hostId: string, vaultId: string) => void;
  onHubOverview: () => void;
  onHubAgentsDashboard?: () => void;
  onHubTemplates: () => void;
  onHubNotesSearch: () => void;
  onHubChatsSearch?: () => void;
  onOpenHost: (hostId: string) => void;
  /** Minimizes/docks the floating panel into the HostRail (Hub) or TabBar (standalone). */
  onMinimize: () => void;
  /** Optional idle fade override for testing/SSR snapshots. */
  initialIdle?: boolean;
  /** PA-252: standalone desktop LIVE pill fallback while the left sidebar is collapsed. */
  liveDock?: { totals: AgentStatusCounts | null; ciDock?: CiDockSummary | null; onRestore: () => void } | null;
}

interface RunningEntry {
  key: string;
  kind: 'session' | 'planner';
  hostId: string;
  hostLabel: string;
  targetId: string;
  title: string;
  subtitle: string;
  dot: ChatDotState | null;
  dotLabel?: string | undefined;
  active: boolean;
}

const KEYBOARD_STEP = 20;

function headerInset(): number {
  if (typeof document === 'undefined') return 0;
  const bar = document.querySelector('.tab-bar');
  if (!bar) return 0;
  const bottom = bar.getBoundingClientRect().bottom;
  return bottom > 0 ? Math.round(bottom) : 0;
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('button, a, input, select, textarea, [role="button"], [data-no-drag]'),
  );
}

function isScheduledCodingChat(
  chat: { cronJobId?: string | null | undefined; plannerChatId?: string | null | undefined },
  plannerById: ReadonlyMap<string, PlannerChat>,
): boolean {
  if (chat.cronJobId) return true;
  if (chat.plannerChatId) {
    const parent = plannerById.get(chat.plannerChatId);
    if (parent && isScheduledPlannerChat(parent, plannerById)) return true;
  }
  return false;
}

/**
 * Counts active/running items shown in the detached compact sidebar panel (used
 * by the docked HostRail tile and standalone TabBar button). Excludes unread
 * outputs from scheduled tasks (cron Pocket Agent chats, their subagents, and
 * cron-spawned coding sessions) so unattended runs do not inflate the count.
 */
export function countFloatingSidebarRunning(
  visible: readonly HostRecord[],
  fleet: Pick<HostFleet, 'stateFor' | 'plannerFor'>,
): number {
  let count = 0;
  for (const host of visible) {
    const hostId = host.endpoint.id;
    const state = fleet.stateFor(hostId);
    const planner = fleet.plannerFor(hostId);
    const plannerById = new Map(planner.chats.map((c) => [c.id, c]));

    for (const chat of planner.chats) {
      if (plannerChatSummaryDot(chat, plannerById)) count++;
    }

    const seenSessions = new Set<string>();
    for (const project of state.projects ?? []) {
      for (const chat of allChats([project])) {
        if (!chat.live || !chat.sessionId || seenSessions.has(chat.sessionId)) continue;
        seenSessions.add(chat.sessionId);
        if (chatDotState(chat) === 'unread' && isScheduledCodingChat(chat, plannerById)) continue;
        count++;
      }
    }

    for (const shell of state.shells ?? []) {
      if (!shell.live || !shell.sessionId || seenSessions.has(shell.sessionId)) continue;
      seenSessions.add(shell.sessionId);
      count++;
    }
  }
  return count;
}

/**
 * PA-219: Compact, draggable floating replacement for the collapsed desktop
 * left sidebar. Shows the active agent/context, tiny icon-only action buttons
 * (New chat, Shell, Agents), actively running sessions, and clickable Note
 * vault titles (without inline tree detail).
 */
export function FloatingSidebarPanel({
  hubView,
  route,
  here,
  hosts,
  visible,
  singleHost,
  showRail,
  fleet,
  onExpandSidebar,
  onCompose,
  onNewShell,
  onOpenAgents,
  onOpenSession,
  onOpenPlannerChat,
  onOpenVaultTitle,
  onHubOverview,
  onHubAgentsDashboard,
  onHubTemplates,
  onHubNotesSearch,
  onHubChatsSearch,
  onOpenHost,
  onMinimize,
  initialIdle = false,
  liveDock = null,
}: Props): JSX.Element {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isHoveredRef = useRef(false);
  const isDraggingRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isIdle, setIsIdle] = useState(initialIdle);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const scheduleIdleFade = useCallback(() => {
    clearIdleTimer();
    if (isHoveredRef.current || isDraggingRef.current) return;
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null;
      if (!isHoveredRef.current && !isDraggingRef.current) {
        setIsIdle(true);
      }
    }, FLOATING_SIDEBAR_IDLE_MS);
  }, [clearIdleTimer]);

  const wakePanel = useCallback(
    (reschedule = false) => {
      clearIdleTimer();
      setIsIdle(false);
      if (reschedule) scheduleIdleFade();
    },
    [clearIdleTimer, scheduleIdleFade],
  );

  // First detach starts at 100% opacity, then fades to translucent after 10s of idle.
  useEffect(() => {
    if (!initialIdle) scheduleIdleFade();
    return clearIdleTimer;
  }, [initialIdle, scheduleIdleFade, clearIdleTimer]);

  const railWidth = showRail ? 56 : 0;
  const measureSize = useCallback(() => {
    const rect = panelRef.current?.getBoundingClientRect();
    return {
      width: rect && rect.width > 0 ? Math.round(rect.width) : FLOATING_SIDEBAR_WIDTH,
      height:
        rect && rect.height > 0
          ? Math.round(rect.height)
          : FLOATING_SIDEBAR_FALLBACK_HEIGHT,
    };
  }, []);

  const currentBounds = useCallback(
    () => ({
      width: typeof window === 'undefined' ? 1280 : window.innerWidth,
      height: typeof window === 'undefined' ? 800 : window.innerHeight,
      topInset: headerInset(),
      margin: FLOATING_SIDEBAR_MARGIN,
    }),
    [],
  );

  const [pos, setPos] = useState<FloatingSidebarPos>(() =>
    loadFloatingSidebarPos(
      {
        width: typeof window === 'undefined' ? 1280 : window.innerWidth,
        height: typeof window === 'undefined' ? 800 : window.innerHeight,
        topInset: headerInset(),
        margin: FLOATING_SIDEBAR_MARGIN,
      },
      { width: FLOATING_SIDEBAR_WIDTH, height: FLOATING_SIDEBAR_FALLBACK_HEIGHT },
      { railWidth },
    ),
  );
  const posRef = useRef(pos);
  posRef.current = pos;

  // Keep position clamped within viewport bounds when mounted, resized, or tab strip appears/disappears.
  const reclamp = useCallback(() => {
    const next = clampFloatingSidebarPos(posRef.current, measureSize(), currentBounds());
    setPos((prev) => (prev.x === next.x && prev.y === next.y ? prev : next));
  }, [measureSize, currentBounds]);

  useEffect(() => {
    reclamp();
  }, [reclamp, route.name, hubView]);

  useEffect(() => {
    window.addEventListener('resize', reclamp);
    return () => window.removeEventListener('resize', reclamp);
  }, [reclamp]);

  useEffect(() => {
    if (isDragging) return;
    saveFloatingSidebarPos(pos);
  }, [pos, isDragging]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const handleHeaderPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (isInteractiveDragTarget(e.target)) return;
      e.preventDefault();
      const startPointer = { x: e.clientX, y: e.clientY };
      const startPos = posRef.current;
      const size = measureSize();
      let moved = false;

      const onMove = (moveEvent: PointerEvent): void => {
        const dx = moveEvent.clientX - startPointer.x;
        const dy = moveEvent.clientY - startPointer.y;
        if (!moved && Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
        if (!moved) {
          moved = true;
          isDraggingRef.current = true;
          wakePanel(false);
          setIsDragging(true);
        }
        const next = moveFromDrag(startPos, dx, dy, size, currentBounds());
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => {
          setPos(next);
          rafRef.current = null;
        });
      };

      const onUp = (upEvent: PointerEvent): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        if (moved) {
          const dx = upEvent.clientX - startPointer.x;
          const dy = upEvent.clientY - startPointer.y;
          const finalPos = moveFromDrag(startPos, dx, dy, size, currentBounds());
          setPos(finalPos);
          saveFloatingSidebarPos(finalPos);
          isDraggingRef.current = false;
          setIsDragging(false);
          scheduleIdleFade();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [measureSize, currentBounds, wakePanel, scheduleIdleFade],
  );

  const handleDragKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -KEYBOARD_STEP;
      else if (e.key === 'ArrowRight') dx = KEYBOARD_STEP;
      else if (e.key === 'ArrowUp') dy = -KEYBOARD_STEP;
      else if (e.key === 'ArrowDown') dy = KEYBOARD_STEP;
      else return;
      e.preventDefault();
      wakePanel(true);
      const next = moveFromDrag(posRef.current, dx, dy, measureSize(), currentBounds());
      setPos(next);
    },
    [measureSize, currentBounds, wakePanel],
  );

  const currentContextLabel = useMemo(() => {
    if (hubView) return 'Hub';
    const hostLabel = hosts.find((h) => h.endpoint.id === here)?.label;
    const hereState = fleet.stateFor(here);
    const herePlanner = fleet.plannerFor(here);

    if (route.name === 'planner-chat') {
      const chat = herePlanner.chats.find((c) => c.id === route.chatId);
      if (chat) return chat.workspaceName || chat.title || 'Pocket Agent';
      return 'Pocket Agent';
    }
    if (route.name === 'terminal') {
      const chat = allChats(hereState.projects ?? []).find((c) => c.sessionId === route.sessionId);
      if (chat) return chat.agentDisplayName || chat.title;
      const shell = (hereState.shells ?? []).find((s) => s.sessionId === route.sessionId);
      if (shell) return `Shell · ${shell.cwdLabel}`;
      return 'Session';
    }
    if (route.name === 'chat') {
      const chat = allChats(hereState.projects ?? []).find(
        (c) => c.conversationId === route.conversationId,
      );
      if (chat) return chat.agentDisplayName || chat.title;
      return 'Chat';
    }
    if (route.name === 'notes-vault') {
      const vault = fleet.vaultsFor(here).find((v) => v.id === route.vaultId);
      if (vault) return vault.name;
      return 'Notes';
    }
    if (route.name === 'agents') return 'Agents';
    if (!singleHost && hostLabel) return hostLabel;
    return 'PocketAgent';
  }, [hubView, hosts, here, fleet, route, singleHost]);

  const runningEntries = useMemo<RunningEntry[]>(() => {
    if (hubView) return [];
    const items: RunningEntry[] = [];
    const multiVisible = visible.length > 1;

    for (const host of visible) {
      const hostId = host.endpoint.id;
      const state = fleet.stateFor(hostId);
      const planner = fleet.plannerFor(hostId);

      // 1. Actively running / attention-needing Pocket Agent chats (and active planner chat),
      // excluding unread finished outputs from scheduled tasks (and their subagents).
      const plannerById = new Map(planner.chats.map((c) => [c.id, c]));
      for (const chat of planner.chats) {
        const isCurrent =
          hostId === here && route.name === 'planner-chat' && route.chatId === chat.id;
        const dot = isCurrent
          ? plannerChatDotState(chat)
          : plannerChatSummaryDot(chat, plannerById);
        if (!dot && !isCurrent) continue;
        items.push({
          key: `planner:${hostId}:${chat.id}`,
          kind: 'planner',
          hostId,
          hostLabel: host.label,
          targetId: chat.id,
          title: chat.title?.trim() || chat.workspaceName || 'Pocket Agent',
          subtitle: multiVisible ? `${chat.workspaceName} · ${host.label}` : chat.workspaceName,
          dot,
          dotLabel: plannerChatDotLabel(chat),
          active: isCurrent,
        });
      }

      // 2. Live coding agent sessions across projects/worktrees (excluding unread
      // finished outputs from scheduled tasks unless currently open).
      const seenSessions = new Set<string>();
      for (const project of state.projects ?? []) {
        const projectRows = allChats([project]);
        for (const chat of projectRows) {
          if (!chat.live || !chat.sessionId || seenSessions.has(chat.sessionId)) continue;
          seenSessions.add(chat.sessionId);
          const isCurrent =
            hostId === here && route.name === 'terminal' && route.sessionId === chat.sessionId;
          const dot = chatDotState(chat);
          if (!isCurrent && dot === 'unread' && isScheduledCodingChat(chat, plannerById)) continue;
          items.push({
            key: `session:${hostId}:${chat.sessionId}`,
            kind: 'session',
            hostId,
            hostLabel: host.label,
            targetId: chat.sessionId,
            title: chat.title,
            subtitle: multiVisible
              ? `${chat.agentDisplayName} · ${project.name} · ${host.label}`
              : `${chat.agentDisplayName} · ${project.name}`,
            dot,
            active: isCurrent,
          });
        }
      }

      // 3. Live shell sessions
      for (const shell of state.shells ?? []) {
        if (!shell.live || !shell.sessionId || seenSessions.has(shell.sessionId)) continue;
        seenSessions.add(shell.sessionId);
        const isCurrent =
          hostId === here && route.name === 'terminal' && route.sessionId === shell.sessionId;
        items.push({
          key: `shell:${hostId}:${shell.sessionId}`,
          kind: 'session',
          hostId,
          hostLabel: host.label,
          targetId: shell.sessionId,
          title: shell.title,
          subtitle: multiVisible
            ? `Shell · ${shell.cwdLabel} · ${host.label}`
            : `Shell · ${shell.cwdLabel}`,
          dot: chatDotState(shell),
          active: isCurrent,
        });
      }
    }

    return items;
  }, [hubView, visible, fleet, here, route]);

  const vaultEntries = useMemo<Array<{ hostId: string; hostLabel: string; vault: NoteVaultInfo }>>(
    () => {
      if (hubView) return [];
      const out: Array<{ hostId: string; hostLabel: string; vault: NoteVaultInfo }> = [];
      for (const host of visible) {
        const hostId = host.endpoint.id;
        for (const vault of fleet.vaultsFor(hostId)) {
          out.push({ hostId, hostLabel: host.label, vault });
        }
      }
      return out;
    },
    [hubView, visible, fleet],
  );

  return (
    <aside
      ref={panelRef}
      className={`floating-sidebar-panel${isDragging ? ' is-dragging' : ''}${isIdle ? ' is-idle' : ''}`}
      style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
      aria-label="Compact workspace panel"
      onPointerEnter={() => {
        isHoveredRef.current = true;
        wakePanel(false);
      }}
      onPointerLeave={() => {
        isHoveredRef.current = false;
        scheduleIdleFade();
      }}
    >
      <div
        className="floating-sidebar-header"
        onPointerDown={handleHeaderPointerDown}
        onKeyDown={handleDragKeyDown}
        tabIndex={0}
        role="group"
        aria-label="Drag compact panel or expand sidebar"
        title="Drag to reposition panel"
      >
        <Icon name="grip" size={14} className="floating-sidebar-grip" />
        <span className="floating-sidebar-context" title={currentContextLabel}>
          {currentContextLabel}
        </span>
        <div className="floating-sidebar-header-actions">
          <button
            type="button"
            className="floating-sidebar-header-btn"
            onClick={onMinimize}
            aria-label="Minimize panel"
            title="Minimize panel"
          >
            <Icon name="minus" size={14} />
          </button>
          <button
            type="button"
            className="floating-sidebar-header-btn floating-sidebar-expand-btn"
            onClick={onExpandSidebar}
            aria-label="Re-attach left sidebar"
            title="Re-attach left sidebar"
          >
            <Icon name="dock-left" size={15} />
          </button>
        </div>
      </div>

      {hubView ? (
        <div className="floating-sidebar-body">
          <div className="floating-sidebar-section">
            <div className="floating-sidebar-section-label">Hub</div>
            <div className="floating-sidebar-list">
              <button
                type="button"
                className={`floating-sidebar-row${
                  route.name !== 'hub-agents' &&
                  route.name !== 'hub-templates' &&
                  route.name !== 'hub-template' &&
                  route.name !== 'hub-notes-search' &&
                  route.name !== 'hub-chats-search'
                    ? ' active'
                    : ''
                }`}
                onClick={onHubOverview}
              >
                <Icon name="hub" size={14} />
                <span className="floating-sidebar-row-title">Overview</span>
              </button>
              {onHubAgentsDashboard && (
                <button
                  type="button"
                  className={`floating-sidebar-row${route.name === 'hub-agents' ? ' active' : ''}`}
                  onClick={onHubAgentsDashboard}
                >
                  <Icon name="dashboard" size={14} />
                  <span className="floating-sidebar-row-title">Agents dashboard</span>
                </button>
              )}
              <button
                type="button"
                className={`floating-sidebar-row${
                  route.name === 'hub-templates' || route.name === 'hub-template' ? ' active' : ''
                }`}
                onClick={onHubTemplates}
              >
                <Icon name="template" size={14} />
                <span className="floating-sidebar-row-title">Config templates</span>
              </button>
              <button
                type="button"
                className={`floating-sidebar-row${route.name === 'hub-notes-search' ? ' active' : ''}`}
                onClick={onHubNotesSearch}
              >
                <Icon name="search" size={14} />
                <span className="floating-sidebar-row-title">Search notes</span>
              </button>
              {onHubChatsSearch && (
                <button
                  type="button"
                  className={`floating-sidebar-row${route.name === 'hub-chats-search' ? ' active' : ''}`}
                  onClick={onHubChatsSearch}
                >
                  <Icon name="search" size={14} />
                  <span className="floating-sidebar-row-title">Search chats</span>
                </button>
              )}
            </div>
          </div>
          {hosts.length > 0 && (
            <div className="floating-sidebar-section">
              <div className="floating-sidebar-section-label">Hosts</div>
              <div className="floating-sidebar-list">
                {hosts.map((host) => (
                  <button
                    key={host.endpoint.id}
                    type="button"
                    className="floating-sidebar-row"
                    onClick={() => onOpenHost(host.endpoint.id)}
                  >
                    <Icon name="host" size={14} />
                    <span className="floating-sidebar-row-title">{host.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="floating-sidebar-body">
          <div className="floating-sidebar-actions" role="toolbar" aria-label="Quick actions">
            <button
              type="button"
              className="floating-sidebar-icon-btn floating-sidebar-icon-btn--primary"
              onClick={() => onCompose(here)}
              aria-label="New chat"
              title="New chat"
            >
              <Icon name="compose" size={15} />
            </button>
            <button
              type="button"
              className="floating-sidebar-icon-btn"
              onClick={() => onNewShell(here)}
              aria-label="New shell"
              title="Shell"
            >
              <Icon name="agent-shell" size={15} />
            </button>
            <button
              type="button"
              className={`floating-sidebar-icon-btn${route.name === 'agents' ? ' active' : ''}`}
              onClick={() => onOpenAgents(here)}
              aria-label="Agents"
              aria-pressed={route.name === 'agents'}
              title="Agents"
            >
              <Icon name="agents" size={15} />
            </button>
          </div>
          {liveDock && (
            <div className="floating-sidebar-live-row">
              <AgentLivePill
                totals={liveDock.totals}
                {...(liveDock.ciDock ? { ciDock: liveDock.ciDock } : {})}
                variant="sidebar"
                onClick={liveDock.onRestore}
              />
            </div>
          )}

          <div className="floating-sidebar-section">
            <div className="floating-sidebar-section-label">
              <span>Running</span>
              {runningEntries.length > 0 && (
                <span className="floating-sidebar-count">{runningEntries.length}</span>
              )}
            </div>
            {runningEntries.length === 0 ? (
              <div className="floating-sidebar-empty">Nothing running</div>
            ) : (
              <div className="floating-sidebar-list">
                {runningEntries.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={`floating-sidebar-row${item.active ? ' active' : ''}`}
                    onClick={() =>
                      item.kind === 'planner'
                        ? onOpenPlannerChat(item.hostId, item.targetId)
                        : onOpenSession(item.hostId, item.targetId)
                    }
                    title={`${item.title} — ${item.subtitle}`}
                  >
                    <span className="floating-sidebar-dot">
                      <ChatStatusDot state={item.dot} label={item.dotLabel} />
                    </span>
                    <span className="floating-sidebar-row-text">
                      <span className="floating-sidebar-row-title">{item.title}</span>
                      <span className="floating-sidebar-row-sub">{item.subtitle}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {vaultEntries.length > 0 && (
            <div className="floating-sidebar-section">
              <div className="floating-sidebar-section-label">Notes</div>
              <div className="floating-sidebar-list">
                {vaultEntries.map(({ hostId, hostLabel, vault }) => {
                  const isActiveVault =
                    hostId === here && route.name === 'notes-vault' && route.vaultId === vault.id;
                  return (
                    <button
                      key={`${hostId}:${vault.id}`}
                      type="button"
                      className={`floating-sidebar-row${isActiveVault ? ' active' : ''}`}
                      onClick={() => onOpenVaultTitle(hostId, vault.id)}
                      title={visible.length > 1 ? `${vault.name} (${hostLabel})` : vault.name}
                    >
                      <Icon name="book" size={14} className="floating-sidebar-vault-icon" />
                      <span className="floating-sidebar-row-text">
                        <span className="floating-sidebar-row-title">{vault.name}</span>
                        {visible.length > 1 && (
                          <span className="floating-sidebar-row-sub">{hostLabel}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
