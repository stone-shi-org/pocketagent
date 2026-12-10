import { useEffect, useMemo, useState } from 'react';
import type {
  AgentBuildWatch,
  BrowserTreeEntry,
  DocWorkspace,
  PlannerChat,
  PlannerWorkspace,
} from '@pocketagent/protocol';
import { isPlannerChatActive, plannerChatDotLabel, plannerChatDotState } from '@pocketagent/protocol';
import { ChatStatusDot } from './ChatStatusDot.js';
import { CiBuildMark } from './CiBuildMark.js';
import { formatChatCiBuildLabel, latestBuildForPlannerChat } from '../hosts/useCiBuilds.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';
import { BrowserTreeRow, pocketBrowserIdFor, useOpenBrowser } from './BrowserButton.js';
import { codeServerLink } from './ProjectList.js';
import { PlannerDirectoryPicker } from './PlannerDirectoryPicker.js';
import {
  PortalContextMenu,
  positionFromContextMenuEvent,
  positionFromTriggerElement,
  type ContextMenuPosition,
} from './PortalContextMenu.js';
import { useHostApi, useHostEndpoint, useHubHostId } from '../hosts/HostContext.js';
import {
  loadPocketAgentsCollapsed,
  loadPocketAgentsTreeState,
  saveCollapsedPocketAgents,
  saveCollapsedPocketAgentCron,
  savePocketAgentsCollapsed,
} from '../hosts/tree-pref.js';

/**
 * PA-166: A chat attached to a document workspace (or a subagent chat spawned
 * by one) lives under the "Workspaces" section rather than under its Pocket
 * Agent in "Pocket Agents", so a workspace chat is not rendered and updated in
 * two places at once.
 */
function belongsToDocWorkspace(
  chat: PlannerChat,
  chatById: ReadonlyMap<string, PlannerChat>,
): boolean {
  let cur: PlannerChat | undefined = chat;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    if (cur.docWorkspaceId) return true;
    seen.add(cur.id);
    cur = cur.parentChatId ? chatById.get(cur.parentChatId) : undefined;
  }
  return false;
}

interface Props {
  /** `null` while the first load is still in flight — see `usePlannerChats`. */
  workspaces: PlannerWorkspace[] | null;
  chats: PlannerChat[];
  /** PA-142: host-folder document workspaces on this host. */
  docWorkspaces?: DocWorkspace[];
  /** Re-fetches both lists — called after every mutation this section makes
      (create/delete a chat), same "write then refresh" shape the section's
      own former `load` used before the poll was lifted into `usePlannerChats`
      (PA-36, so `DesktopShell` can share the same poller for its tab titles
      instead of running a second one alongside this section's). */
  refresh: () => Promise<void>;
  onOpenChat: (chatId: string) => void;
  /** PA-58: closes the open tab for a removed chat, matching the auto-close
      other session types execute on removal. */
  onCloseChat?: (chatId: string) => void;
  /** Mirror a tree pin toggle onto any open tab without opening a new one. */
  onChatPinChanged?: (chatId: string, pinned: boolean) => void;
  /** Show only pinned Pocket Agent chats. */
  pinnedOnly?: boolean;
  onApiError: (error: unknown) => void;
  activeChatId?: string | null;
  /** PA-130: base URL of code-server on this host (`HostInfo.codeServerBaseUrl`),
      so each Pocket Agent workspace row can offer the same "Open in code-server"
      button that coding-agent project folders have. */
  codeServerBaseUrl?: string | null;
  /**
   * PA-178: running shared browsers on this host (`ProjectsState.browsers`).
   * Null or absent where the host has none, so no "Open browser" either.
   */
  browsers?: BrowserTreeEntry[] | null;
  /** PA-259: Watched CI builds on this host for chat-row markers. */
  ciBuilds?: readonly AgentBuildWatch[];
}

/**
 * PA-6: "Pocket Agents" — parallel to "Projects", one section per named
 * agent (a planner workspace) with its chats nested underneath, exactly the
 * grouping `ProjectSection` already gives project folders. Was missing
 * entirely before this fix and reachable only from the overflow menu, which
 * the reporter flagged as a bug in its own right: an agent's chats are just
 * as much "what was I doing" content as a project's, and deserve the same
 * home-screen presence, not a menu item.
 *
 * PA-142: Also renders the "Workspaces" group inside the Pocket Agents section,
 * listing host-folder document workspaces with their attached chats nested
 * underneath so the three-category rule holds across both layouts.
 */
export function PocketAgentsSection({
  workspaces,
  chats,
  docWorkspaces = [],
  refresh,
  onOpenChat,
  onCloseChat,
  onChatPinChanged,
  pinnedOnly = false,
  onApiError,
  activeChatId,
  codeServerBaseUrl,
  browsers = null,
  ciBuilds,
}: Props): JSX.Element | null {
  const api = useHostApi();
  const openBrowser = useOpenBrowser();
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  const hostId = endpoint.id;
  const [sectionCollapsed, setSectionCollapsed] = useState(() => loadPocketAgentsCollapsed(hostId));
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadPocketAgentsTreeState(hostId).collapsed);
  const [cronCollapsed, setCronCollapsed] = useState<Set<string>>(() => loadPocketAgentsTreeState(hostId).cronCollapsed);
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  // Which item's context menu is open (via `...` trigger or right-click).
  const [contextMenu, setContextMenu] = useState<
    | { kind: 'workspace'; workspace: PlannerWorkspace; chatCount: number; codeServerHref: string | null; pos: ContextMenuPosition }
    | { kind: 'doc-workspace'; docWs: DocWorkspace; codeServerHref: string | null; pos: ContextMenuPosition }
    | { kind: 'chat'; chat: PlannerChat; pos: ContextMenuPosition }
    | { kind: 'cron-group'; workspaceId: string; expanded: boolean; pos: ContextMenuPosition }
    | null
  >(null);
  const [pickingDocWorkspaceDir, setPickingDocWorkspaceDir] = useState(false);
  const [renamingDocWorkspace, setRenamingDocWorkspace] = useState<{ id: string; name: string } | null>(null);
  const [confirmDeleteChat, setConfirmDeleteChat] = useState<PlannerChat | null>(null);
  const [deletingPinned, setDeletingPinned] = useState(false);

  // Sync collapsed state when switching host if this instance is reused
  useEffect(() => {
    setSectionCollapsed(loadPocketAgentsCollapsed(hostId));
    const loaded = loadPocketAgentsTreeState(hostId);
    setCollapsed(loaded.collapsed);
    setCronCollapsed(loaded.cronCollapsed);
  }, [hostId]);

  const toggle = (id: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedPocketAgents(hostId, next);
      return next;
    });

  const toggleCron = (id: string): void =>
    setCronCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedPocketAgentCron(hostId, next);
      return next;
    });

  const chatById = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);

  // Auto-expand scheduled jobs if activeChatId belongs to a scheduled job chat
  useEffect(() => {
    if (activeChatId) {
      for (const ws of workspaces ?? []) {
        const wsChats = chats.filter(
          (c) => c.workspaceId === ws.id && !belongsToDocWorkspace(c, chatById),
        );
        if (wsChats.some((c) => c.id === activeChatId && Boolean(c.cronJobId))) {
          setCronCollapsed((prev) => {
            if (!prev.has(ws.id)) return prev;
            const next = new Set(prev);
            next.delete(ws.id);
            saveCollapsedPocketAgentCron(hostId, next);
            return next;
          });
        }
      }
    }
  }, [activeChatId, workspaces, chats, chatById, hostId]);

  const newChat = (workspaceId: string): void => {
    setBusy((prev) => new Set(prev).add(workspaceId));
    void (async () => {
      try {
        const chat = await api.createPlannerChat({ workspaceId });
        onOpenChat(chat.id);
        await refresh();
      } catch (err) {
        onApiError(err);
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(workspaceId);
          return next;
        });
      }
    })();
  };

  const newDocWorkspaceChat = (docWorkspaceId: string): void => {
    const defaultAgentId = workspaces?.[0]?.id;
    setBusy((prev) => new Set(prev).add(docWorkspaceId));
    void (async () => {
      try {
        const chat = await api.createPlannerChat({
          ...(defaultAgentId ? { workspaceId: defaultAgentId } : {}),
          docWorkspaceId,
        });
        onOpenChat(chat.id);
        await refresh();
      } catch (err) {
        onApiError(err);
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(docWorkspaceId);
          return next;
        });
      }
    })();
  };

  const createDocWorkspaceFromPath = (pickedPath: string, opts?: { create?: boolean }): void => {
    setPickingDocWorkspaceDir(false);
    void (async () => {
      try {
        await api.createDocWorkspace({
          path: pickedPath,
          ...(opts?.create ? { createPath: true } : {}),
        });
        await refresh();
      } catch (err) {
        onApiError(err);
      }
    })();
  };

  const saveDocWorkspaceRename = (id: string, name: string): void => {
    const trimmed = name.trim();
    setRenamingDocWorkspace(null);
    if (!trimmed) return;
    void (async () => {
      try {
        await api.updateDocWorkspace(id, { name: trimmed });
        await refresh();
      } catch (err) {
        onApiError(err);
      }
    })();
  };

  const toggleDocWorkspaceAutoApprove = (docWs: DocWorkspace): void => {
    setContextMenu(null);
    void (async () => {
      try {
        await api.updateDocWorkspace(docWs.id, { autoApproveEdits: !docWs.autoApproveEdits });
        await refresh();
      } catch (err) {
        onApiError(err);
      }
    })();
  };

  const removeDocWorkspace = (docWorkspaceId: string): void => {
    setContextMenu(null);
    void (async () => {
      try {
        await api.deleteDocWorkspace(docWorkspaceId);
        await refresh();
      } catch (err) {
        onApiError(err);
      }
    })();
  };

  /** Drop one chat from the list — the "X" on a chat row. Hard-deletes the
   * DB row; the transcript file on disk is left alone (see
   * `PlannerChatService.remove`'s doc comment), same "removing a chat never
   * deletes a transcript" discipline the project-chat tree's own "Remove"
   * follows.
   *
   * PA-58: closes the open tab immediately so removing a chat does not leave
   * an active/orphaned tab showing a deleted session. */
  const removeChat = (chatId: string): void => {
    onCloseChat?.(chatId);
    void (async () => {
      try {
        await api.deletePlannerChat(chatId);
      } catch (err) {
        onApiError(err);
      } finally {
        await refresh();
      }
    })();
  };

  const toggleChatPin = (chat: PlannerChat): void => {
    const nextPinned = !chat.pinned;
    onChatPinChanged?.(chat.id, nextPinned);
    void (async () => {
      try {
        await api.setChatPin({ kind: 'planner', id: chat.id, pinned: nextPinned });
      } catch (err) {
        onApiError(err);
      } finally {
        await refresh();
      }
    })();
  };

  const requestRemoveChat = (chat: PlannerChat): void => {
    if (chat.pinned) {
      setConfirmDeleteChat(chat);
      return;
    }
    removeChat(chat.id);
  };

  /** PA-35: "Delete N finished chats" from a workspace's "..." menu. A
   * planner chat has no `live` field to exclude (see
   * `DeleteAllPlannerChatsResponse`'s doc comment), so this clears every
   * unpinned chat in the workspace while leaving pinned chats untouched. */
  const deleteAllChats = (workspaceId: string): void => {
    setContextMenu(null);
    setBusy((prev) => new Set(prev).add(workspaceId));
    // PA-58 / PA-166: close any open tabs belonging to cleared chats (skip pinned and active/waiting)
    const wsChats = chats.filter(
      (c) =>
        c.workspaceId === workspaceId &&
        !belongsToDocWorkspace(c, chatById) &&
        !c.pinned &&
        !isPlannerChatActive(c),
    );
    for (const chat of wsChats) {
      onCloseChat?.(chat.id);
    }
    void (async () => {
      try {
        await api.deleteAllPlannerChats(workspaceId);
      } catch (err) {
        onApiError(err);
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(workspaceId);
          return next;
        });
        await refresh();
      }
    })();
  };

  // Loading and "no agents at all" (should not happen post-seeding, but a
  // fresh boot racing this request is possible) both render nothing rather
  // than an empty section header — same "don't flash an empty state" choice
  // `ProjectList` makes while `projects === null`.
  if (workspaces === null || workspaces.length === 0) return null;

  const nonNotesDocWorkspaces = docWorkspaces.filter((docWs) => docWs.kind !== 'notes');
  const visibleChats = pinnedOnly ? chats.filter((c) => Boolean(c.pinned)) : chats;
  if (pinnedOnly && visibleChats.length === 0) return null;
  const visibleWorkspaces = pinnedOnly
    ? workspaces.filter((ws) =>
        visibleChats.some((c) => c.workspaceId === ws.id && !belongsToDocWorkspace(c, chatById)),
      )
    : workspaces;
  const visibleDocWorkspaces = pinnedOnly
    ? nonNotesDocWorkspaces.filter((docWs) => visibleChats.some((c) => c.docWorkspaceId === docWs.id))
    : nonNotesDocWorkspaces;
  const segmentCount = visibleWorkspaces.length + visibleDocWorkspaces.length;
  const isSectionCollapsed = !pinnedOnly && sectionCollapsed;
  const toggleSectionCollapsed = (): void => {
    setSectionCollapsed((prev) => {
      const next = !prev;
      savePocketAgentsCollapsed(hostId, next);
      return next;
    });
  };

  return (
    <div className="agents-section pocket-agents-section sidebar-segment">
      <div className="shell-head segment-head">
        <h2 className="section-heading">
          <button
            type="button"
            className="shell-head-toggle segment-toggle"
            onClick={toggleSectionCollapsed}
            aria-expanded={!isSectionCollapsed}
          >
            <span className="segment-icon-badge" aria-hidden="true">
              <Icon name="agents" size={14} className="segment-icon" />
            </span>
            <span className="segment-label">Pocket Agents</span>
            <Icon name="chevron-down" className={`project-caret${isSectionCollapsed ? ' closed' : ''}`} />
            {isSectionCollapsed && segmentCount > 0 && (
              <span className="project-count">{segmentCount}</span>
            )}
          </button>
        </h2>
      </div>
      {!isSectionCollapsed && (
        <>
          {visibleWorkspaces.map((ws) => {
        const isCollapsed = !pinnedOnly && collapsed.has(ws.id);
        const allWsChats = chats.filter(
          (c) => c.workspaceId === ws.id && !belongsToDocWorkspace(c, chatById),
        );
        const clearableWsChatCount = allWsChats.filter(
          (c) => !c.pinned && !isPlannerChatActive(c),
        ).length;
        const wsChats = pinnedOnly ? allWsChats.filter((c) => Boolean(c.pinned)) : allWsChats;
        const mainChats = wsChats.filter((c) => !c.parentChatId);
        const cronChats = mainChats.filter((c) => Boolean(c.cronJobId));
        const regularChats = mainChats.filter((c) => !c.cronJobId);
        const isCronExpanded = pinnedOnly || !cronCollapsed.has(ws.id);
        const visibleCronChats = cronChats.slice(0, 10);
        const mainChatIds = new Set(mainChats.map((c) => c.id));
        const orphanSubagentChats = wsChats.filter((c) => c.parentChatId && !mainChatIds.has(c.parentChatId));

        const renderChatGroup = (chat: PlannerChat) => {
          const children = wsChats.filter((c) => c.parentChatId === chat.id);
          return (
            <div key={chat.id} className="planner-chat-group">
              <div
                className="chat-line master-chat-line"
                onContextMenu={(e) => {
                  const pos = positionFromContextMenuEvent(e, 92, 184);
                  setContextMenu({ kind: 'chat', chat, pos });
                }}
              >
                <button
                  type="button"
                  className={`chat-row${activeChatId === chat.id ? ' active' : ''}`}
                  onClick={() => onOpenChat(chat.id)}
                  title={chat.title ?? 'Untitled chat'}
                >
                  <span className="chat-title">
                    <ChatStatusDot state={plannerChatDotState(chat)} label={plannerChatDotLabel(chat)} />
                    {chat.mcpClient && (
                      <span title={`Created by MCP client ${chat.mcpClient}`}>
                        <Icon
                          name="mcp"
                          size={13}
                          className="chat-cron-badge"
                          aria-label={`Created by MCP client ${chat.mcpClient}`}
                        />
                      </span>
                    )}
                    {chat.title ?? 'Untitled chat'}
                  </span>
                  {(() => {
                    const ci = latestBuildForPlannerChat(ciBuilds, chat.id);
                    return ci ? (
                      <CiBuildMark
                        state={ci.state}
                        unseen={ci.unseen}
                        size="sm"
                        label={formatChatCiBuildLabel(ci)}
                        className="chat-ci-mark"
                      />
                    ) : null;
                  })()}
                </button>
                <button
                  type="button"
                  className={`chat-pin-btn${chat.pinned ? ' pinned' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleChatPin(chat);
                  }}
                  aria-label={
                    chat.pinned
                      ? `Unpin ${chat.title ?? 'Untitled chat'}`
                      : `Pin ${chat.title ?? 'Untitled chat'}`
                  }
                  aria-pressed={Boolean(chat.pinned)}
                  title={chat.pinned ? 'Pinned — click to unpin' : 'Pin chat'}
                >
                  <Icon name="pin" size={12} />
                </button>
                <button
                  type="button"
                  className="chat-remove"
                  onClick={() => requestRemoveChat(chat)}
                  aria-label={`Delete ${chat.title ?? 'Untitled chat'}`}
                  title="Delete chat"
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              {children.map((sub) => (
                <div
                  key={sub.id}
                  className="chat-line subagent-chat-line"
                  onContextMenu={(e) => {
                    const pos = positionFromContextMenuEvent(e, 92, 184);
                    setContextMenu({ kind: 'chat', chat: sub, pos });
                  }}
                >
                  <button
                    type="button"
                    className={`chat-row subagent-chat-row${activeChatId === sub.id ? ' active' : ''}`}
                    onClick={() => onOpenChat(sub.id)}
                    title={sub.title ?? 'Untitled chat'}
                  >
                    <span className="chat-title">
                      <ChatStatusDot state={plannerChatDotState(sub)} label={plannerChatDotLabel(sub)} />
                      <span className="chat-planner-badge" title="Subagent chat">
                        <Icon name="agent-generic" size={13} />
                      </span>
                      {sub.title ?? 'Untitled chat'}
                    </span>
                    {(() => {
                      const ci = latestBuildForPlannerChat(ciBuilds, sub.id);
                      return ci ? (
                        <CiBuildMark
                          state={ci.state}
                          unseen={ci.unseen}
                          size="sm"
                          label={formatChatCiBuildLabel(ci)}
                          className="chat-ci-mark"
                        />
                      ) : null;
                    })()}
                  </button>
                  <button
                    type="button"
                    className={`chat-pin-btn${sub.pinned ? ' pinned' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleChatPin(sub);
                    }}
                    aria-label={
                      sub.pinned
                        ? `Unpin ${sub.title ?? 'Untitled chat'}`
                        : `Pin ${sub.title ?? 'Untitled chat'}`
                    }
                    aria-pressed={Boolean(sub.pinned)}
                    title={sub.pinned ? 'Pinned — click to unpin' : 'Pin chat'}
                  >
                    <Icon name="pin" size={12} />
                  </button>
                  <button
                    type="button"
                    className="chat-remove"
                    onClick={() => requestRemoveChat(sub)}
                    aria-label={`Delete ${sub.title ?? 'Untitled chat'}`}
                    title="Delete chat"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ))}
            </div>
          );
        };

        const codeServerHref =
          codeServerBaseUrl && ws.path
            ? codeServerLink(codeServerBaseUrl, ws.path, endpoint, hubHostId)
            : null;
        const browserRow = browsers?.find((b) => b.id === pocketBrowserIdFor(ws.id));

        return (
          <div key={ws.id}>
            <div
              className="project-head"
              onContextMenu={(e) => {
                const pos = positionFromContextMenuEvent(e, 180, 210);
                setContextMenu({
                  kind: 'workspace',
                  workspace: ws,
                  chatCount: clearableWsChatCount,
                  codeServerHref,
                  pos,
                });
              }}
            >
              <button
                type="button"
                className="project-name"
                onClick={() => toggle(ws.id)}
                aria-expanded={!isCollapsed}
                title={ws.name}
              >
                <span className="project-icon">
                  <Icon name="agent-generic" className="folder" />
                </span>
                <span className="project-label">{ws.name}</span>
                <Icon name="chevron-down" className={`project-caret${isCollapsed ? ' closed' : ''}`} />
                {isCollapsed && <span className="project-count">{wsChats.length}</span>}
              </button>
              <button
                type="button"
                className="round-btn plain"
                disabled={busy.has(ws.id)}
                onClick={() => newChat(ws.id)}
                aria-label={`New chat with ${ws.name}`}
                title={`New chat with ${ws.name}`}
              >
                <Icon name="compose" size={19} />
              </button>
              {codeServerHref && (
                <a
                  className="round-btn plain"
                  href={codeServerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open ${ws.name} in code-server`}
                  title={`Open ${ws.name} in code-server`}
                >
                  <Icon name="code" size={19} />
                </a>
              )}
              <button
                type="button"
                className="round-btn plain"
                onClick={(e) => {
                  if (contextMenu?.kind === 'workspace' && contextMenu.workspace.id === ws.id) {
                    setContextMenu(null);
                    return;
                  }
                  const pos = positionFromTriggerElement(e.currentTarget, 180, 210);
                  setContextMenu({
                    kind: 'workspace',
                    workspace: ws,
                    chatCount: clearableWsChatCount,
                    codeServerHref,
                    pos,
                  });
                }}
                aria-label={`Options for ${ws.name}`}
                aria-expanded={contextMenu?.kind === 'workspace' && contextMenu.workspace.id === ws.id}
              >
                <Icon name="ellipsis" size={18} />
              </button>
            </div>
            {!isCollapsed && regularChats.length === 0 && cronChats.length === 0 && !browserRow && (
              <div className="project-empty">No chats yet</div>
            )}
            {!isCollapsed && browserRow && <BrowserTreeRow entry={browserRow} />}
            {!isCollapsed && regularChats.map(renderChatGroup)}
            {!isCollapsed && cronChats.length > 0 && (
              <div className="subagents-group scheduled-jobs-group">
                <div
                  className="subagents-head project-head"
                  onContextMenu={(e) => {
                    const pos = positionFromContextMenuEvent(e, 56, 176);
                    setContextMenu({
                      kind: 'cron-group',
                      workspaceId: ws.id,
                      expanded: isCronExpanded,
                      pos,
                    });
                  }}
                >
                  <button
                    type="button"
                    className="project-name subagents-toggle"
                    onClick={() => toggleCron(ws.id)}
                    aria-expanded={isCronExpanded}
                    title="Scheduled jobs"
                  >
                    <span className="project-icon">
                      <Icon name="clock" className="folder" />
                    </span>
                    <span className="project-label">Scheduled jobs</span>
                    <Icon
                      name="chevron-down"
                      className={`project-caret${isCronExpanded ? '' : ' closed'}`}
                    />
                    <span className="project-count">{cronChats.length}</span>
                  </button>
                </div>
                {isCronExpanded && (
                  <>
                    {visibleCronChats.map(renderChatGroup)}
                    {cronChats.length > 10 && (
                      <div className="chats-more-hint" title="Older runs can be opened from the Scheduled Job page">
                        Showing latest 10 runs
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            {!isCollapsed &&
              orphanSubagentChats.map((chat) => (
                <div
                  key={chat.id}
                  className="chat-line subagent-chat-line"
                  onContextMenu={(e) => {
                    const pos = positionFromContextMenuEvent(e, 92, 184);
                    setContextMenu({ kind: 'chat', chat, pos });
                  }}
                >
                  <button
                    type="button"
                    className={`chat-row subagent-chat-row${activeChatId === chat.id ? ' active' : ''}`}
                    onClick={() => onOpenChat(chat.id)}
                    title={chat.title ?? 'Untitled chat'}
                  >
                    <span className="chat-title">
                      <ChatStatusDot state={plannerChatDotState(chat)} label={plannerChatDotLabel(chat)} />
                      <span className="chat-planner-badge" title="Subagent chat">
                        <Icon name="agent-generic" size={13} />
                      </span>
                      {chat.title ?? 'Untitled chat'}
                    </span>
                    {(() => {
                      const ci = latestBuildForPlannerChat(ciBuilds, chat.id);
                      return ci ? (
                        <CiBuildMark
                          state={ci.state}
                          unseen={ci.unseen}
                          size="sm"
                          label={formatChatCiBuildLabel(ci)}
                          className="chat-ci-mark"
                        />
                      ) : null;
                    })()}
                  </button>
                  <button
                    type="button"
                    className={`chat-pin-btn${chat.pinned ? ' pinned' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleChatPin(chat);
                    }}
                    aria-label={
                      chat.pinned
                        ? `Unpin ${chat.title ?? 'Untitled chat'}`
                        : `Pin ${chat.title ?? 'Untitled chat'}`
                    }
                    aria-pressed={Boolean(chat.pinned)}
                    title={chat.pinned ? 'Pinned — click to unpin' : 'Pin chat'}
                  >
                    <Icon name="pin" size={12} />
                  </button>
                  <button
                    type="button"
                    className="chat-remove"
                    onClick={() => requestRemoveChat(chat)}
                    aria-label={`Delete ${chat.title ?? 'Untitled chat'}`}
                    title="Delete chat"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ))}
          </div>
        );
      })}

      {/* PA-142 / PA-157: "Workspaces" group inside the Pocket Agents section */}
      {(!pinnedOnly || visibleDocWorkspaces.length > 0) && (
      <div className="doc-workspaces-group">
        <div className="section-head">
          <h2 className="section-heading">Workspaces</h2>
          <button
            type="button"
            className="round-btn plain section-head-action"
            onClick={() => setPickingDocWorkspaceDir(true)}
            aria-label="Add document workspace"
            title="Add document workspace folder"
          >
            <Icon name="plus" size={18} />
          </button>
        </div>

        {visibleDocWorkspaces.map((docWs) => {
          const collapseKey = `docws:${docWs.id}`;
          const isCollapsed = !pinnedOnly && collapsed.has(collapseKey);
          const attachedChats = visibleChats.filter(
            (c) => c.docWorkspaceId === docWs.id && !c.parentChatId,
          );
          const codeServerHref =
            codeServerBaseUrl && docWs.path
              ? codeServerLink(codeServerBaseUrl, docWs.path, endpoint, hubHostId)
              : null;

          return (
            <div key={docWs.id} className="doc-workspace-block">
              <div
                className="project-head"
                onContextMenu={(e) => {
                  if (renamingDocWorkspace?.id === docWs.id) return;
                  const pos = positionFromContextMenuEvent(e, 220, 224);
                  setContextMenu({ kind: 'doc-workspace', docWs, codeServerHref, pos });
                }}
              >
                {renamingDocWorkspace?.id === docWs.id ? (
                  <form
                    className="doc-ws-rename-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      saveDocWorkspaceRename(docWs.id, renamingDocWorkspace.name);
                    }}
                  >
                    <input
                      type="text"
                      value={renamingDocWorkspace.name}
                      onChange={(e) =>
                        setRenamingDocWorkspace({ id: docWs.id, name: e.target.value })
                      }
                      aria-label="Workspace name"
                      autoFocus
                    />
                    <button type="submit" className="planner-btn">
                      Save
                    </button>
                    <button
                      type="button"
                      className="planner-btn"
                      onClick={() => setRenamingDocWorkspace(null)}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="project-name"
                    onClick={() => toggle(collapseKey)}
                    aria-expanded={!isCollapsed}
                    title={docWs.path}
                  >
                    <span className="project-icon">
                      <Icon name="folder" className="folder" />
                    </span>
                    <span className="project-label">{docWs.name}</span>
                    {docWs.autoApproveEdits && (
                      <span
                        className="doc-auto-approve-badge"
                        title="Edits to files inside this workspace run without asking"
                      >
                        Auto-approve edits
                      </span>
                    )}
                    <Icon
                      name="chevron-down"
                      className={`project-caret${isCollapsed ? ' closed' : ''}`}
                    />
                    {isCollapsed && (
                      <span className="project-count">{attachedChats.length}</span>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="round-btn plain"
                  disabled={busy.has(docWs.id)}
                  onClick={() => newDocWorkspaceChat(docWs.id)}
                  aria-label={`New chat in ${docWs.name}`}
                  title={`New chat in ${docWs.name}`}
                >
                  <Icon name="compose" size={19} />
                </button>
                {codeServerHref && (
                  <a
                    className="round-btn plain"
                    href={codeServerHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open ${docWs.name} in code-server`}
                    title={`Open ${docWs.name} in code-server`}
                  >
                    <Icon name="code" size={19} />
                  </a>
                )}
                <button
                  type="button"
                  className="round-btn plain"
                  onClick={(e) => {
                    if (contextMenu?.kind === 'doc-workspace' && contextMenu.docWs.id === docWs.id) {
                      setContextMenu(null);
                      return;
                    }
                    const pos = positionFromTriggerElement(e.currentTarget, 220, 224);
                    setContextMenu({ kind: 'doc-workspace', docWs, codeServerHref, pos });
                  }}
                  aria-label={`Options for ${docWs.name}`}
                  aria-expanded={contextMenu?.kind === 'doc-workspace' && contextMenu.docWs.id === docWs.id}
                >
                  <Icon name="ellipsis" size={18} />
                </button>
              </div>

              {!isCollapsed && attachedChats.length === 0 && (
                <div className="project-empty">No attached chats yet</div>
              )}
              {!isCollapsed &&
                attachedChats.map((chat) => {
                  const children = visibleChats.filter((c) => c.parentChatId === chat.id);
                  return (
                    <div key={chat.id} className="planner-chat-group">
                      <div
                        className="chat-line master-chat-line"
                        onContextMenu={(e) => {
                          const pos = positionFromContextMenuEvent(e, 92, 184);
                          setContextMenu({ kind: 'chat', chat, pos });
                        }}
                      >
                        <button
                          type="button"
                          className={`chat-row${activeChatId === chat.id ? ' active' : ''}`}
                          onClick={() => onOpenChat(chat.id)}
                          title={`${chat.title ?? 'Untitled chat'} (${chat.workspaceName})`}
                        >
                          <span className="chat-title">
                            <ChatStatusDot state={plannerChatDotState(chat)} label={plannerChatDotLabel(chat)} />
                            {chat.title ?? 'Untitled chat'}
                            <span className="chat-doc-ws-badge" title={`Agent: ${chat.workspaceName}`}>
                              {chat.workspaceName}
                            </span>
                          </span>
                          {(() => {
                            const ci = latestBuildForPlannerChat(ciBuilds, chat.id);
                            return ci ? (
                              <CiBuildMark
                                state={ci.state}
                                unseen={ci.unseen}
                                size="sm"
                                label={formatChatCiBuildLabel(ci)}
                                className="chat-ci-mark"
                              />
                            ) : null;
                          })()}
                        </button>
                        <button
                          type="button"
                          className={`chat-pin-btn${chat.pinned ? ' pinned' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleChatPin(chat);
                          }}
                          aria-label={
                            chat.pinned
                              ? `Unpin ${chat.title ?? 'Untitled chat'}`
                              : `Pin ${chat.title ?? 'Untitled chat'}`
                          }
                          aria-pressed={Boolean(chat.pinned)}
                          title={chat.pinned ? 'Pinned — click to unpin' : 'Pin chat'}
                        >
                          <Icon name="pin" size={12} />
                        </button>
                        <button
                          type="button"
                          className="chat-remove"
                          onClick={() => requestRemoveChat(chat)}
                          aria-label={`Delete ${chat.title ?? 'Untitled chat'}`}
                          title="Delete chat"
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                      {children.map((sub) => (
                        <div
                          key={sub.id}
                          className="chat-line subagent-chat-line"
                          onContextMenu={(e) => {
                            const pos = positionFromContextMenuEvent(e, 92, 184);
                            setContextMenu({ kind: 'chat', chat: sub, pos });
                          }}
                        >
                          <button
                            type="button"
                            className={`chat-row subagent-chat-row${activeChatId === sub.id ? ' active' : ''}`}
                            onClick={() => onOpenChat(sub.id)}
                            title={sub.title ?? 'Untitled chat'}
                          >
                            <span className="chat-title">
                              <ChatStatusDot state={plannerChatDotState(sub)} label={plannerChatDotLabel(sub)} />
                              <span className="chat-planner-badge" title="Subagent chat">
                                <Icon name="agent-generic" size={13} />
                              </span>
                              {sub.title ?? 'Untitled chat'}
                            </span>
                            {(() => {
                              const ci = latestBuildForPlannerChat(ciBuilds, sub.id);
                              return ci ? (
                                <CiBuildMark
                                  state={ci.state}
                                  unseen={ci.unseen}
                                  size="sm"
                                  label={formatChatCiBuildLabel(ci)}
                                  className="chat-ci-mark"
                                />
                              ) : null;
                            })()}
                          </button>
                          <button
                            type="button"
                            className={`chat-pin-btn${sub.pinned ? ' pinned' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleChatPin(sub);
                            }}
                            aria-label={
                              sub.pinned
                                ? `Unpin ${sub.title ?? 'Untitled chat'}`
                                : `Pin ${sub.title ?? 'Untitled chat'}`
                            }
                            aria-pressed={Boolean(sub.pinned)}
                            title={sub.pinned ? 'Pinned — click to unpin' : 'Pin chat'}
                          >
                            <Icon name="pin" size={12} />
                          </button>
                          <button
                            type="button"
                            className="chat-remove"
                            onClick={() => requestRemoveChat(sub)}
                            aria-label={`Delete ${sub.title ?? 'Untitled chat'}`}
                            title="Delete chat"
                          >
                            <Icon name="close" size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
      )}
        </>
      )}

      {contextMenu && (
        <PortalContextMenu
          pos={contextMenu.pos}
          onClose={() => setContextMenu(null)}
          ariaLabel={
            contextMenu.kind === 'workspace'
              ? `Options for ${contextMenu.workspace.name}`
              : contextMenu.kind === 'doc-workspace'
                ? `Options for ${contextMenu.docWs.name}`
                : contextMenu.kind === 'chat'
                  ? `Options for ${contextMenu.chat.title ?? 'Untitled chat'}`
                  : 'Scheduled jobs options'
          }
        >
          {contextMenu.kind === 'workspace' && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={busy.has(contextMenu.workspace.id)}
                onClick={() => {
                  const wsId = contextMenu.workspace.id;
                  setContextMenu(null);
                  newChat(wsId);
                }}
              >
                New chat
              </button>
              {contextMenu.codeServerHref && (
                <a
                  role="menuitem"
                  href={contextMenu.codeServerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setContextMenu(null)}
                >
                  Open in code-server
                </a>
              )}
              {browsers && (
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item-icon"
                  onClick={() => {
                    const wsId = contextMenu.workspace.id;
                    setContextMenu(null);
                    openBrowser(pocketBrowserIdFor(wsId));
                  }}
                >
                  <Icon name="globe" size={16} /> Open browser
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={contextMenu.chatCount === 0 || busy.has(contextMenu.workspace.id)}
                onClick={() => deleteAllChats(contextMenu.workspace.id)}
              >
                {contextMenu.chatCount === 0
                  ? 'Nothing finished to clear'
                  : `Clear ${contextMenu.chatCount} finished chat${contextMenu.chatCount === 1 ? '' : 's'}`}
              </button>
            </>
          )}
          {contextMenu.kind === 'doc-workspace' && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={busy.has(contextMenu.docWs.id)}
                onClick={() => {
                  const id = contextMenu.docWs.id;
                  setContextMenu(null);
                  newDocWorkspaceChat(id);
                }}
              >
                New chat
              </button>
              {contextMenu.codeServerHref && (
                <a
                  role="menuitem"
                  href={contextMenu.codeServerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setContextMenu(null)}
                >
                  Open in code-server
                </a>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.docWs;
                  setContextMenu(null);
                  setRenamingDocWorkspace({ id: target.id, name: target.name });
                }}
              >
                Rename workspace
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={
                  !contextMenu.docWs.autoApproveEdits &&
                  contextMenu.docWs.versionStoreAvailable === false
                }
                title={
                  contextMenu.docWs.versionStoreAvailable === false
                    ? 'Version store is unavailable; auto-approve edits requires automatic versions'
                    : undefined
                }
                onClick={() => toggleDocWorkspaceAutoApprove(contextMenu.docWs)}
              >
                {contextMenu.docWs.autoApproveEdits
                  ? 'Require approval for workspace edits'
                  : 'Auto-approve workspace edits'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                disabled={chats.some((c) => c.docWorkspaceId === contextMenu.docWs.id && Boolean(c.pinned))}
                title={
                  chats.some((c) => c.docWorkspaceId === contextMenu.docWs.id && Boolean(c.pinned))
                    ? 'Unpin chats in this workspace first'
                    : undefined
                }
                onClick={() => removeDocWorkspace(contextMenu.docWs.id)}
              >
                Remove workspace
              </button>
            </>
          )}
          {contextMenu.kind === 'chat' && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const id = contextMenu.chat.id;
                  setContextMenu(null);
                  onOpenChat(id);
                }}
              >
                Open chat
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.chat;
                  setContextMenu(null);
                  toggleChatPin(target);
                }}
              >
                {contextMenu.chat.pinned ? 'Unpin chat' : 'Pin chat'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  const target = contextMenu.chat;
                  setContextMenu(null);
                  requestRemoveChat(target);
                }}
              >
                Delete chat
              </button>
            </>
          )}
          {contextMenu.kind === 'cron-group' && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const wsId = contextMenu.workspaceId;
                setContextMenu(null);
                toggleCron(wsId);
              }}
            >
              {contextMenu.expanded ? 'Collapse scheduled jobs' : 'Expand scheduled jobs'}
            </button>
          )}
        </PortalContextMenu>
      )}

      {confirmDeleteChat && (
        <ConfirmDialog
          title="Delete pinned chat?"
          body={`"${confirmDeleteChat.title ?? 'Untitled chat'}" is pinned. Delete it anyway?`}
          confirmLabel="Delete"
          danger
          busy={deletingPinned}
          onConfirm={async () => {
            const target = confirmDeleteChat;
            setDeletingPinned(true);
            try {
              onChatPinChanged?.(target.id, false);
              onCloseChat?.(target.id);
              await api.deletePlannerChat(target.id);
              await refresh();
            } catch (err) {
              onApiError(err);
            } finally {
              setDeletingPinned(false);
              setConfirmDeleteChat(null);
            }
          }}
          onCancel={() => setConfirmDeleteChat(null)}
        />
      )}

      {pickingDocWorkspaceDir && (
        <PlannerDirectoryPicker
          onClose={() => setPickingDocWorkspaceDir(false)}
          onPick={createDocWorkspaceFromPath}
          onApiError={onApiError}
        />
      )}
    </div>
  );
}
