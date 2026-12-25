import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatDotState } from '@pocketagent/protocol';
import { ChatStatusDot } from './ChatStatusDot.js';
import { Icon } from './Icon.js';
import { nativeBridge } from '../native-bridge.js';

export interface InkBreakoutTabItem {
  id: string;
  path: string;
  label: string;
  title?: string;
  dirty?: boolean;
  pinned?: boolean;
  preview?: boolean;
}

export interface InkBreakoutSyncIndicator {
  tone: 'idle' | 'syncing' | 'dirty' | 'warning' | 'danger';
  title: string;
  ariaLabel: string;
}

export interface InkBreakoutTopBarProps {
  libraryOpen: boolean;
  onToggleLibrary: () => void;
  showPagesToggle: boolean;
  pagesPanelOpen: boolean;
  onTogglePagesPanel: () => void;
  tabs: readonly InkBreakoutTabItem[];
  activeTabId: string | null;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onDoubleClickTab?: (id: string) => void;
  onNewNotebook: () => void;
  onImportPdf: () => void;
  onQuickOpen: () => void;
  chatOpen: boolean;
  chatDot?: ChatDotState | null;
  onToggleChat: () => void;
  syncIndicator?: InkBreakoutSyncIndicator | null;
  syncPopoverOpen?: boolean;
  syncPopoverNode?: ReactNode;
  onClickSync?: () => void;
  zen: boolean;
  onToggleZen: () => void;
  isActiveInkNotebook: boolean;
  isViewingMarkdownOrSource: boolean;
  onOpenInFullApp: () => void;
  onOpenClassicBreakout: () => void;
  onToggleMarkdownOrSource: () => void;
  onOpenStickersAndSettings: () => void;
  onManagePdfPages: () => void;
}

/**
 * PA-303: Slim GoodNotes-style Document Tab Bar (Row 1, ~36px) for dedicated
 * Ink Breakout mode (`#/breakout/ink/<vaultId>[/<notePath>]`).
 *
 * Stacks directly above PA-302's single-row Ink Toolbar with zero Markdown
 * editor chrome (`Read / Live / Source`, `Split`, path header, duplicate save
 * pill, or permanent vault tree).
 */
export function InkBreakoutTopBar({
  libraryOpen,
  onToggleLibrary,
  showPagesToggle,
  pagesPanelOpen,
  onTogglePagesPanel,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onDoubleClickTab,
  onNewNotebook,
  onImportPdf,
  onQuickOpen,
  chatOpen,
  chatDot,
  onToggleChat,
  syncIndicator,
  syncPopoverOpen = false,
  syncPopoverNode,
  onClickSync,
  zen,
  onToggleZen,
  isActiveInkNotebook,
  isViewingMarkdownOrSource,
  onOpenInFullApp,
  onOpenClassicBreakout,
  onToggleMarkdownOrSource,
  onOpenStickersAndSettings,
  onManagePdfPages,
}: InkBreakoutTopBarProps): JSX.Element {
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const activeTabRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  useEffect(() => {
    if (!addMenuOpen && !moreMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setAddMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addMenuOpen, moreMenuOpen]);

  return (
    <header
      className="ink-breakout-tabbar"
      data-testid="ink-breakout-tabbar"
      aria-label="Ink notebook tabs and actions"
    >
      {/* Left: < Library + Pages sidebar toggle */}
      <div className="ink-breakout-tabbar-left">
        <button
          type="button"
          className={`ink-breakout-library-btn${libraryOpen ? ' active' : ''}`}
          data-testid="ink-breakout-library-btn"
          aria-expanded={libraryOpen}
          aria-label="Open notebook library"
          title="Notebook & Vault Library"
          onClick={() => {
            setAddMenuOpen(false);
            setMoreMenuOpen(false);
            onToggleLibrary();
          }}
        >
          <Icon name="chevron-left" size={14} />
          <span>Library</span>
        </button>

        {showPagesToggle && (
          <button
            type="button"
            className={`ink-breakout-icon-btn ink-breakout-pages-toggle${pagesPanelOpen ? ' active' : ''}`}
            data-testid="ink-breakout-pages-toggle"
            aria-pressed={pagesPanelOpen}
            aria-label={pagesPanelOpen ? 'Hide pages sidebar' : 'Show pages sidebar'}
            title={pagesPanelOpen ? 'Hide Pages panel' : 'Show Pages panel'}
            onClick={onTogglePagesPanel}
          >
            <Icon name="dock-left" size={15} />
          </button>
        )}
      </div>

      {/* Center: GoodNotes document tabs + quick-open/create (+) */}
      <div className="ink-breakout-tabs-scroll" role="tablist" aria-label="Open notebooks">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              ref={isActive ? activeTabRef : undefined}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              data-testid={`ink-breakout-tab-${tab.id}`}
              data-note-path={tab.path}
              className={[
                'ink-breakout-tab',
                isActive ? 'active' : '',
                tab.preview ? 'preview' : '',
                tab.pinned ? 'pinned' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={tab.title ?? tab.path}
              onClick={() => {
                if (!isActive) nativeBridge.haptic('selection');
                onSelectTab(tab.id);
              }}
              onDoubleClick={() => onDoubleClickTab?.(tab.id)}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectTab(tab.id);
                }
              }}
            >
              {tab.pinned && <Icon name="pin" size={11} className="ink-breakout-tab-pin" />}
              <span className="ink-breakout-tab-label">{tab.label}</span>
              {tab.dirty && (
                <span className="ink-breakout-tab-dirty" aria-label="Unsaved changes" />
              )}
              <button
                type="button"
                className="ink-breakout-tab-close"
                aria-label={`Close ${tab.label}`}
                title={`Close ${tab.label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          );
        })}

        <div className="ink-breakout-menu-anchor">
          <button
            type="button"
            className={`ink-breakout-icon-btn ink-breakout-add-btn${addMenuOpen ? ' active' : ''}`}
            data-testid="ink-breakout-add-tab-btn"
            aria-label="Open or create notebook"
            aria-expanded={addMenuOpen}
            aria-haspopup="menu"
            title="Open or create notebook"
            onClick={() => {
              setMoreMenuOpen(false);
              setAddMenuOpen((v) => !v);
            }}
          >
            <Icon name="plus" size={14} />
          </button>
          {addMenuOpen && (
            <>
              <div
                className="menu-backdrop"
                role="presentation"
                onClick={() => setAddMenuOpen(false)}
              />
              <div
                className="ink-breakout-dropdown ink-breakout-dropdown--left"
                role="menu"
                aria-label="Open or create notebook"
                data-testid="ink-breakout-add-menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onNewNotebook();
                  }}
                >
                  <Icon name="notebook" size={14} />
                  <span>New notebook…</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onImportPdf();
                  }}
                >
                  <Icon name="upload" size={14} />
                  <span>Import PDF…</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  onClick={() => {
                    setAddMenuOpen(false);
                    onQuickOpen();
                  }}
                >
                  <Icon name="search" size={14} />
                  <span>Quick open…</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  onClick={() => {
                    setAddMenuOpen(false);
                    if (!libraryOpen) onToggleLibrary();
                  }}
                >
                  <Icon name="book" size={14} />
                  <span>Browse Library</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Right: AI Chat (sparkles), Sync status dot, Zen/Fullscreen, More (•••) */}
      <div className="ink-breakout-tabbar-right">
        <button
          type="button"
          className={`ink-breakout-icon-btn ink-breakout-chat-btn${chatOpen ? ' active' : ''}`}
          data-testid="ink-breakout-chat-btn"
          aria-expanded={chatOpen}
          aria-label="Toggle Vault AI chat"
          title={
            chatOpen
              ? 'Hide Vault AI chat (Ctrl/Cmd+Shift+L)'
              : 'Open Vault AI chat (Ctrl/Cmd+Shift+L)'
          }
          onClick={onToggleChat}
        >
          <Icon name="sparkles" size={15} />
          {chatDot && <ChatStatusDot state={chatDot} />}
        </button>

        {syncIndicator && onClickSync && (
          <div className="ink-breakout-sync-anchor">
            <button
              type="button"
              className={`ink-breakout-icon-btn ink-breakout-sync-btn tone-${syncIndicator.tone}`}
              data-testid="ink-breakout-sync-btn"
              data-sync-tone={syncIndicator.tone}
              aria-label={syncIndicator.ariaLabel}
              aria-expanded={syncPopoverOpen}
              title={syncIndicator.title}
              onClick={onClickSync}
            >
              <span
                className={`ink-breakout-sync-dot tone-${syncIndicator.tone}`}
                aria-hidden="true"
              />
            </button>
            {syncPopoverNode}
          </div>
        )}

        <button
          type="button"
          className={`ink-breakout-icon-btn ink-breakout-zen-btn${zen ? ' active' : ''}`}
          data-testid="ink-breakout-zen-btn"
          aria-pressed={zen}
          aria-label={zen ? 'Exit Zen / Fullscreen mode' : 'Zen / Fullscreen mode'}
          title={
            zen
              ? 'Exit Zen mode (Ctrl/Cmd+Shift+\\)'
              : 'Zen / Fullscreen — hide tab bar for focused writing (Ctrl/Cmd+Shift+\\)'
          }
          onClick={onToggleZen}
        >
          <Icon name={zen ? 'minimize' : 'expand'} size={14} />
        </button>

        <div className="ink-breakout-menu-anchor">
          <button
            type="button"
            className={`ink-breakout-icon-btn ink-breakout-more-btn${moreMenuOpen ? ' active' : ''}`}
            data-testid="ink-breakout-more-btn"
            aria-label="More notebook options"
            aria-expanded={moreMenuOpen}
            aria-haspopup="menu"
            title="More options"
            onClick={() => {
              setAddMenuOpen(false);
              setMoreMenuOpen((v) => !v);
            }}
          >
            <Icon name="ellipsis" size={16} />
          </button>

          {moreMenuOpen && (
            <>
              <div
                className="menu-backdrop"
                role="presentation"
                onClick={() => setMoreMenuOpen(false)}
              />
              <div
                className="ink-breakout-dropdown ink-breakout-dropdown--right"
                role="menu"
                aria-label="Ink breakout options"
                data-testid="ink-breakout-more-menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  data-testid="ink-breakout-menu-full-app"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenInFullApp();
                  }}
                >
                  <Icon name="external-link" size={14} />
                  <span>Open in full app</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  data-testid="ink-breakout-menu-classic-breakout"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenClassicBreakout();
                  }}
                >
                  <Icon name="columns" size={14} />
                  <span>Open classic Notes breakout</span>
                </button>
                <div className="ink-breakout-menu-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  data-testid="ink-breakout-menu-source"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onToggleMarkdownOrSource();
                  }}
                >
                  <Icon name={isViewingMarkdownOrSource ? 'notebook' : 'code'} size={14} />
                  <span>
                    {isViewingMarkdownOrSource ? 'Back to Ink Notebook' : 'View Markdown / Source'}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ink-breakout-menu-item"
                  data-testid="ink-breakout-menu-stickers"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenStickersAndSettings();
                  }}
                >
                  <Icon name="settings" size={14} />
                  <span>Stickers &amp; Settings</span>
                </button>
                {isActiveInkNotebook && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ink-breakout-menu-item"
                    data-testid="ink-breakout-menu-manage-pages"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onManagePdfPages();
                    }}
                  >
                    <Icon name="layers" size={14} />
                    <span>Manage PDF pages</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
