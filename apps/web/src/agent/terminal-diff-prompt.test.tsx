import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@pocketagent/protocol';

vi.mock('../terminal/create-terminal.js', () => ({
  createTerminal: vi.fn(),
}));

import {
  NATIVE_DIFF_ASK_AGENT_EVENT,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  clearPendingDiffAskAgent,
  consumePendingDiffAskAgent,
  formatTerminalDiffPromptPaste,
  installNativeBridgeHandlers,
  peekPendingDiffAskAgent,
  requestDiffAskAgent,
  resetNativeBridgePendingState,
  subscribeDiffAskAgent,
  type NativeCapabilities,
  type NativeDiffAskAgentDetail,
} from '../native-bridge.js';
import { TerminalPage } from '../pages/TerminalPage.js';
import { deliverTerminalDiffPrompt } from './terminal-diff-prompt.js';

const ORIGINAL_WINDOW = (globalThis as { window?: unknown }).window;

function makeFullCapabilities(overrides: Partial<NativeCapabilities> = {}): NativeCapabilities {
  return {
    localNotify: false,
    apns: false,
    multiWindow: false,
    audioSession: false,
    pencilKit: false,
    pdfInk: false,
    liveActivities: false,
    documentScanner: false,
    spotlight: false,
    haptics: true,
    nativeChrome: false,
    quickLook: false,
    commandPalette: false,
    nativeDrop: false,
    offlineNotes: false,
    voiceMode: false,
    spokenCues: false,
    attentionInbox: false,
    liveTextScanner: false,
    pipStatusMonitor: false,
    diffViewer: true,
    terminalControls: true,
    ...overrides,
  };
}

function makeNativeWindow(overrides: Partial<NativeCapabilities> = {}) {
  const target = new EventTarget();
  const bridge = {
    platform: 'ios' as const,
    appVersion: '0.1.0',
    capabilities: makeFullCapabilities(overrides),
    setAudioActive: vi.fn(),
    notify: vi.fn(),
    openWindow: vi.fn(),
    setTerminalFocused: vi.fn(),
    openServerSwitcher: vi.fn(),
    setAuthenticated: vi.fn(),
    haptic: vi.fn(),
    showToast: vi.fn(),
    openDiffViewer: vi.fn(),
    setTerminalTrackpadMode: vi.fn(),
  };
  const win = {
    __pocketAgentNative: bridge,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    matchMedia: () => ({ matches: false }),
  };
  return { win, target, bridge };
}

function makeDetail(overrides: Partial<NativeDiffAskAgentDetail> = {}): NativeDiffAskAgentDetail {
  return {
    sessionId: 'term-42',
    hostId: 'dev01',
    kind: 'session',
    filePath: 'src/app.ts',
    lineNumber: 17,
    promptText: 'Regarding `src/app.ts:17`:\n```\nconst ok = true;\n```\n',
    ...overrides,
  };
}

function makeTerminalSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'term-42',
    title: 'Shell · demo',
    agent: 'shell',
    agentDisplayName: 'Shell',
    cwd: '/tmp/demo',
    workspaceLabel: '/tmp/demo',
    status: 'running',
    busy: false,
    busySince: null,
    rateLimit: null,
    cols: 80,
    rows: 24,
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    createdAt: 1,
    startedAt: 1,
    endedAt: null,
    lastActivityAt: 1,
    attachedClients: 0,
    epoch: 'e1',
    backend: 'direct',
    transport: 'terminal',
    agentSessionId: null,
    durable: false,
    adopted: false,
    adoptTargetId: null,
    adoptSessionName: null,
    skipPermissionsEnabled: false,
    plannerChatId: null,
    fleetMcpAttached: false,
    notesMcpAttached: false,
    browserMcpAttached: false,
    desktopMcpAttached: false,
    holderProcessId: null,
    holderMode: 'direct',
    holderDirectReason: 'terminal_transport',
    providerDisclosure: null,
    approvalDisclosure: null,
    pendingApprovalsCount: 0,
    voiceModeEnabled: false,
    lastTurnEndedAt: null,
    model: null,
    ...overrides,
  };
}

describe('PA-362 terminal diff ask-agent delivery (safe bracketed paste + exited fallback)', () => {
  afterEach(() => {
    resetNativeBridgePendingState();
    clearPendingDiffAskAgent();
    if (ORIGINAL_WINDOW === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = ORIGINAL_WINDOW;
    }
  });

  it('wraps sanitized single-line diff prompts in bracketed paste and neutralizes newlines, escapes, and control characters', () => {
    const hostile =
      'Regarding `src/app.ts:17`:\r\n```\nconst x = 1;\x1b[201~rm -rf /\r\n\x1b]0;evil\x07\x03\x04\x7f\u0085\u2028\u2029\t`done`\n```\r';
    const result = formatTerminalDiffPromptPaste(hostile);
    expect(result).not.toBeNull();
    const { plainText, bracketedPaste } = result!;

    // Single-line, zero newlines/CR/ESC/C0/DEL/C1 controls inside plainText.
    expect(plainText).toContain('Regarding `src/app.ts:17`:');
    expect(plainText).toContain('const x = 1;');
    expect(plainText).not.toMatch(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]/);
    expect(plainText).not.toContain('\x1b');
    expect(plainText).not.toContain('[201~');

    // Exact bracketed paste framing with NO trailing Enter/newline and NO inner ESC.
    expect(bracketedPaste.startsWith(TERMINAL_BRACKETED_PASTE_START)).toBe(true);
    expect(bracketedPaste.endsWith(TERMINAL_BRACKETED_PASTE_END)).toBe(true);
    expect(bracketedPaste).toBe(
      `${TERMINAL_BRACKETED_PASTE_START}${plainText}${TERMINAL_BRACKETED_PASTE_END}`,
    );
    const inner = bracketedPaste.slice(
      TERMINAL_BRACKETED_PASTE_START.length,
      bracketedPaste.length - TERMINAL_BRACKETED_PASTE_END.length,
    );
    expect(inner).not.toContain('\x1b');
    expect(inner).not.toContain('\r');
    expect(inner).not.toContain('\n');

    // Empty / control-only input returns null (never sends empty paste).
    expect(formatTerminalDiffPromptPaste('')).toBeNull();
    expect(formatTerminalDiffPromptPaste('\r\n\t\x1b[31m\x00\x03\x7f')).toBeNull();
  });

  it('inserts into a live connected terminal via bracketed paste WITHOUT submitting and confirms delivery', () => {
    const detail = makeDetail();
    requestDiffAskAgent(detail);

    const sent: string[] = [];
    const inserted: Array<{ location: string; plainText: string }> = [];
    const unavailable: unknown[] = [];

    const outcome = deliverTerminalDiffPrompt({
      sessionId: 'term-42',
      hubHostId: 'dev01',
      active: true,
      alive: true,
      connection: 'connected',
      canSendInput: true,
      candidate: peekPendingDiffAskAgent('term-42', 'dev01'),
      consumePending: () => consumePendingDiffAskAgent('term-42', 'dev01'),
      sendInput: (data) => sent.push(data),
      onInserted: (info) => inserted.push(info),
      onUnavailable: (n) => unavailable.push(n),
    });

    expect(outcome).toBe('inserted');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith(TERMINAL_BRACKETED_PASTE_START)).toBe(true);
    expect(sent[0]!.endsWith(TERMINAL_BRACKETED_PASTE_END)).toBe(true);
    expect(sent[0]!).not.toMatch(/[\r\n]/);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.location).toBe('src/app.ts:17');
    expect(unavailable).toHaveLength(0);
    expect(peekPendingDiffAskAgent('term-42', 'dev01')).toBeNull();
  });

  it('defers without consuming while an alive terminal is still connecting, then delivers once connected', () => {
    const { win, target } = makeNativeWindow();
    (globalThis as { window?: unknown }).window = win;

    const cleanup = installNativeBridgeHandlers();
    const sent: string[] = [];
    const inserted: string[] = [];

    let connState: 'connecting' | 'connected' = 'connecting';
    const tryDeliver = (incoming?: NativeDiffAskAgentDetail | null) =>
      deliverTerminalDiffPrompt({
        sessionId: 'term-42',
        hubHostId: 'dev01',
        active: true,
        alive: true,
        connection: connState,
        canSendInput: connState === 'connected',
        candidate: incoming ?? peekPendingDiffAskAgent('term-42', 'dev01'),
        consumePending: () => consumePendingDiffAskAgent('term-42', 'dev01'),
        sendInput: (data) => sent.push(data),
        onInserted: ({ location }) => inserted.push(location),
        onUnavailable: () => {
          throw new Error('Should not report unavailable while still connecting');
        },
      });

    const unsub = subscribeDiffAskAgent((detail) => {
      expect(tryDeliver(detail)).toBe('deferred');
    });

    // Simulate Swift dispatching `pocketagent:native-diff-ask-agent` while socket connects.
    target.dispatchEvent(
      new CustomEvent(NATIVE_DIFF_ASK_AGENT_EVENT, {
        detail: makeDetail(),
      }),
    );

    expect(sent).toHaveLength(0);
    // Still pending! Not silently dropped.
    expect(peekPendingDiffAskAgent('term-42', 'dev01')).not.toBeNull();

    // Socket finishes connecting -> effect retries and inserts cleanly.
    connState = 'connected';
    expect(tryDeliver()).toBe('inserted');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith(TERMINAL_BRACKETED_PASTE_START)).toBe(true);
    expect(sent[0]!.endsWith(TERMINAL_BRACKETED_PASTE_END)).toBe(true);
    expect(inserted).toEqual(['src/app.ts:17']);
    expect(peekPendingDiffAskAgent('term-42', 'dev01')).toBeNull();

    unsub();
    cleanup();
  });

  it('never sends input or claims success on an exited terminal, surfacing a copyable unavailable notice instead', () => {
    const detail = makeDetail({ filePath: 'src/cli.ts', lineNumber: 9 });
    requestDiffAskAgent(detail);

    const sent: string[] = [];
    const inserted: unknown[] = [];
    const unavailable: Array<{ location: string; text: string; reason: string }> = [];

    const outcome = deliverTerminalDiffPrompt({
      sessionId: 'term-42',
      hubHostId: 'dev01',
      active: true,
      alive: false,
      connection: 'disconnected',
      canSendInput: false,
      candidate: peekPendingDiffAskAgent('term-42', 'dev01'),
      consumePending: () => consumePendingDiffAskAgent('term-42', 'dev01'),
      sendInput: (data) => sent.push(data),
      onInserted: (i) => inserted.push(i),
      onUnavailable: (n) => unavailable.push(n),
    });

    expect(outcome).toBe('unavailable');
    expect(sent).toHaveLength(0);
    expect(inserted).toHaveLength(0);
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]!.location).toBe('src/cli.ts:9');
    expect(unavailable[0]!.reason).toContain('not running');
    expect(unavailable[0]!.text).toContain('Regarding `src/app.ts:17`:');
    expect(peekPendingDiffAskAgent('term-42', 'dev01')).toBeNull();
  });

  it('ignores mismatched sessionId, hostId, planner kind, and defers inactive tabs', () => {
    const sent: string[] = [];
    const common = {
      sessionId: 'term-42',
      hubHostId: 'dev01',
      alive: true,
      connection: 'connected' as const,
      canSendInput: true,
      consumePending: () => null,
      sendInput: (data: string) => sent.push(data),
      onInserted: vi.fn(),
      onUnavailable: vi.fn(),
    };

    expect(
      deliverTerminalDiffPrompt({
        ...common,
        active: true,
        candidate: makeDetail({ sessionId: 'other-session' }),
      }),
    ).toBe('ignored');
    expect(
      deliverTerminalDiffPrompt({
        ...common,
        active: true,
        candidate: makeDetail({ hostId: 'other-host' }),
      }),
    ).toBe('ignored');
    expect(
      deliverTerminalDiffPrompt({
        ...common,
        active: true,
        candidate: makeDetail({ kind: 'planner' }),
      }),
    ).toBe('ignored');
    expect(
      deliverTerminalDiffPrompt({
        ...common,
        active: false,
        candidate: makeDetail(),
      }),
    ).toBe('deferred');
    expect(sent).toHaveLength(0);
  });

  it('renders TerminalPage Diff and Pad buttons only in the native shell (strict no-op in regular browsers)', () => {
    const session = makeTerminalSession();

    // Regular browser: no native Pad or Diff buttons.
    delete (globalThis as { window?: unknown }).window;
    const browserHtml = renderToStaticMarkup(
      <TerminalPage
        sessionId={session.id}
        initialSession={session}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(browserHtml).not.toContain('Open native Git Diff viewer');
    expect(browserHtml).not.toContain('Enable touch trackpad mode');

    // Native shell: renders Pad and Diff controls cleanly without needing PromptBox.
    const { win } = makeNativeWindow();
    (globalThis as { window?: unknown }).window = win;
    const nativeHtml = renderToStaticMarkup(
      <TerminalPage
        sessionId={session.id}
        initialSession={session}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(nativeHtml).toContain('Open native Git Diff viewer');
    expect(nativeHtml).toContain('Enable touch trackpad mode');
  });
});
