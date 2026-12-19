import { useCallback, useRef, type CSSProperties } from 'react';
import type { ChatDotState } from '@pocketagent/protocol';
import type { ResizeEdge } from '../notes/floating-panel.js';
import { useFloatingPanel } from '../notes/useFloatingPanel.js';
import { DetectedQuestionChips } from './DetectedQuestionChips.js';
import { Icon } from './Icon.js';
import { VaultChatPanel, type VaultChatPanelProps } from './VaultChatPanel.js';

const RESIZE_HANDLES: readonly {
  edge: ResizeEdge;
  cls: string;
  label: string;
  orientation: 'horizontal' | 'vertical' | undefined;
}[] = [
  { edge: 'top', cls: 'top', label: 'Resize AI chat height', orientation: 'horizontal' },
  { edge: 'bottom', cls: 'bottom', label: 'Resize AI chat height from bottom', orientation: 'horizontal' },
  { edge: 'left', cls: 'left', label: 'Resize AI chat width', orientation: 'vertical' },
  { edge: 'right', cls: 'right', label: 'Resize AI chat width from right', orientation: 'vertical' },
  { edge: 'top-left', cls: 'corner', label: 'Resize AI chat (double-click to reset)', orientation: undefined },
  { edge: 'bottom-right', cls: 'bottom-right', label: 'Resize AI chat from bottom-right', orientation: undefined },
];

export interface FloatingVaultChatPanelProps extends Omit<VaultChatPanelProps, 'onClose' | 'hideCloseButton'> {
  open: boolean;
  dotState: ChatDotState | null;
  /** PA-204: Extra right inset (px) when a desktop right-side dock is open so default chat placement never overlaps it. */
  rightInset?: number;
  onOpenChange: (open: boolean) => void;
  onFocusPanel?: () => void;
}

/**
 * PA-201 (ported from IQB AI-Coding floating Ask AI):
 * Floating launcher pill (draggable, glowing, with live status indicator) that
 * expands into a movable, 6-edge resizable, maximizable, minimizable floating
 * chat window hosting `VaultChatPanel`.
 */
export function FloatingVaultChatPanel({
  open,
  dotState,
  rightInset = 0,
  onOpenChange,
  onFocusPanel,
  ...chatProps
}: FloatingVaultChatPanelProps): JSX.Element {
  const panel = useFloatingPanel();
  const launcherRef = useRef<HTMLButtonElement | null>(null);

  const {
    maximized,
    width: panelWidth,
    height: panelHeight,
    x: panelX,
    y: panelY,
    launcherX,
    launcherY,
  } = panel.layout;

  const minimizeAndFocusLauncher = useCallback(() => {
    onOpenChange(false);
    requestAnimationFrame(() => launcherRef.current?.focus());
  }, [onOpenChange]);

  const isRunning = dotState === 'running';
  const isApproval = dotState === 'approval';
  const hasUnread = dotState === 'unread';
  const hasLauncherPos = typeof launcherX === 'number' && typeof launcherY === 'number';
  const hasWindowPos = !maximized && typeof panelX === 'number' && typeof panelY === 'number';

  if (!open) {
    const label = isRunning
      ? 'AI Chat is replying…'
      : isApproval
        ? 'AI Chat · Approval needed'
        : 'AI Chat';

    const hasCoderPad = Boolean(chatProps.coderpadContext?.connected);
    const hasQuestions = Boolean(
      chatProps.detectedQuestions &&
        chatProps.detectedQuestions.length > 0 &&
        chatProps.onAnswerDetectedQuestion &&
        chatProps.onDismissDetectedQuestion,
    );

    const floatingChipStyle: CSSProperties = (() => {
      if (hasLauncherPos) {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
        const clampedLeft = Math.max(12, Math.min(launcherX, vw - 332));
        if (launcherY >= 140) {
          return {
            left: clampedLeft,
            bottom: Math.max(12, vh - launcherY + 10),
            right: 'auto',
            top: 'auto',
          };
        }
        return {
          left: clampedLeft,
          top: launcherY + 52,
          right: 'auto',
          bottom: 'auto',
        };
      }
      return rightInset > 0 ? { right: 20 + rightInset } : {};
    })();

    return (
      <>
        {hasQuestions &&
          chatProps.detectedQuestions &&
          chatProps.onAnswerDetectedQuestion &&
          chatProps.onDismissDetectedQuestion && (
            <DetectedQuestionChips
              questions={chatProps.detectedQuestions}
              coderpad={chatProps.coderpadContext}
              hasOpenNote={Boolean(chatProps.noteContext.notePath && chatProps.noteContext.includeNotePath)}
              variant="floating"
              floatingStyle={floatingChipStyle}
              onAnswer={chatProps.onAnswerDetectedQuestion}
              onDismiss={chatProps.onDismissDetectedQuestion}
            />
          )}
        <button
          ref={launcherRef}
          type="button"
          data-testid="notes-floating-chat-launcher"
          className={`notes-floating-chat-launcher${panel.isDragging ? ' is-dragging' : ''}`}
          style={
            hasLauncherPos
              ? { left: launcherX, top: launcherY, right: 'auto', bottom: 'auto' }
              : rightInset > 0
                ? { right: 20 + rightInset }
                : undefined
          }
          onPointerDown={panel.startLauncherDrag}
          onClick={() => {
            if (panel.consumeJustDragged()) return;
            onOpenChange(true);
          }}
          aria-expanded={false}
          aria-label={`Open Vault AI Chat${isRunning ? ' (replying)' : isApproval ? ' (approval needed)' : hasUnread ? ' (new reply)' : ''}${hasCoderPad ? ' · CoderPad connected' : ''}`}
          title={
            hasCoderPad
              ? `Vault AI Chat · CoderPad connected (${chatProps.coderpadContext?.activeFile ?? 'live'}) · Drag to move · ⌘⇧L`
              : 'Vault AI Chat · Drag to move · ⌘⇧L'
          }
        >
          <Icon name="grip" size={13} className="notes-floating-drag-grip" />
          {isRunning ? (
            <span className="notes-floating-launcher-spinner" aria-hidden="true" />
          ) : (
            <Icon name="sparkles" size={16} className="notes-floating-launcher-sparkle" />
          )}
          <span className="notes-floating-launcher-label">{label}</span>
          {hasCoderPad && (
            <span
              className="notes-floating-coderpad-badge"
              data-testid="notes-floating-coderpad-badge"
              title={`CoderPad synced${chatProps.coderpadContext?.activeFile ? `: ${chatProps.coderpadContext.activeFile}` : ''}`}
            >
              <span className="coderpad-context-dot" aria-hidden="true" />
              CP
            </span>
          )}
          {(hasUnread || isApproval) && !isRunning && (
            <span
              className={`notes-floating-unread-dot${isApproval ? ' approval' : ''}`}
              aria-hidden="true"
            />
          )}
        </button>
      </>
    );
  }

  return (
    <div
      className={`notes-floating-chat-window${maximized ? ' is-maximized' : ''}${panel.isResizing ? ' is-resizing' : ''}${panel.isDragging ? ' is-dragging' : ''}`}
      style={{
        ['--notes-floating-top-inset' as string]: `${panel.topInset}px`,
        ...(maximized ? {} : { width: panelWidth, height: panelHeight }),
        ...(hasWindowPos
          ? { left: panelX, top: panelY, right: 'auto', bottom: 'auto' }
          : !maximized && rightInset > 0
            ? { right: 20 + rightInset }
            : {}),
      }}
      role="region"
      aria-label="Vault AI chat"
      data-testid="notes-floating-chat-window"
      onFocus={onFocusPanel}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          if (e.currentTarget.querySelector('[role="alertdialog"], [role="dialog"]')) {
            return;
          }
          e.stopPropagation();
          minimizeAndFocusLauncher();
        }
      }}
    >
      {RESIZE_HANDLES.map((h) => (
        <div
          key={h.edge}
          className={`notes-floating-resize-handle notes-floating-resize-handle--${h.cls}`}
          role="separator"
          aria-orientation={h.orientation}
          aria-label={h.label}
          title={h.edge === 'top-left' ? 'Drag to resize · double-click to reset' : undefined}
          tabIndex={0}
          onPointerDown={panel.startResize(h.edge)}
          onKeyDown={panel.keyResize(h.edge)}
          onDoubleClick={h.edge === 'top-left' ? panel.resetSize : undefined}
        />
      ))}

      <div
        className="notes-floating-chat-header"
        title="Drag to move · double-click to maximize"
        onPointerDown={panel.startWindowDrag}
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) panel.toggleMaximize();
        }}
      >
        <div className="notes-floating-chat-title">
          <Icon name="grip" size={13} className="notes-floating-drag-grip" />
          <Icon name="sparkles" size={15} className="notes-floating-header-sparkle" />
          <span>AI Chat</span>
          <span className="notes-floating-chat-vault-name">{chatProps.vault.name}</span>
        </div>
        <div className="notes-floating-chat-header-actions">
          <button
            type="button"
            className="notes-floating-icon-btn"
            onClick={panel.toggleMaximize}
            title={maximized ? 'Restore size' : 'Maximize'}
            aria-label={maximized ? 'Restore AI chat size' : 'Maximize AI chat'}
            aria-pressed={maximized}
          >
            <Icon name={maximized ? 'minimize' : 'maximize'} size={14} />
          </button>
          <button
            type="button"
            className="notes-floating-icon-btn"
            onClick={minimizeAndFocusLauncher}
            title="Minimize to pill (Esc)"
            aria-label="Minimize AI chat"
          >
            <Icon name="minus" size={14} />
          </button>
        </div>
      </div>

      <div className="notes-floating-chat-body">
        <VaultChatPanel
          {...chatProps}
          hideCloseButton
          onClose={minimizeAndFocusLauncher}
        />
      </div>
    </div>
  );
}
