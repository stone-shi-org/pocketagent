import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlannerSettingsDto, TranscriptSearchStatus } from '@pocketagent/protocol';
import type * as HostContextModule from '../hosts/HostContext.js';
import {
  ChatTranscriptSearchSection,
  ChatTranscriptSearchSettingsCard,
  DesktopControlSection,
  ProcessBackendSection,
  SessionHolderSection,
} from './SettingsPage.js';
import { WINDOWS_NO_TMUX_REASON } from '../hosts/host-profile.js';

interface HookEffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookHarness } = vi.hoisted(() => ({
  hookHarness: {
    enabled: false,
    states: [] as unknown[],
    effects: [] as HookEffectEntry[],
    callbacks: [] as Array<{ deps: readonly unknown[] | undefined; fn: unknown }>,
    cursor: { state: 0, effect: 0, callback: 0 },
  },
}));

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHookHarness(): void {
  for (const eff of hookHarness.effects) eff.cleanup?.();
  hookHarness.states = [];
  hookHarness.effects = [];
  hookHarness.callbacks = [];
  hookHarness.cursor = { state: 0, effect: 0, callback: 0 };
}

function flushHookEffects(): void {
  for (const eff of hookHarness.effects) {
    if (eff.pending) {
      const fn = eff.pending;
      eff.pending = null;
      eff.cleanup?.();
      eff.cleanup = null;
      const ret = fn();
      if (typeof ret === 'function') eff.cleanup = ret;
    }
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!hookHarness.enabled) return actual.useState(initial);
      const idx = hookHarness.cursor.state++;
      if (idx >= hookHarness.states.length) {
        hookHarness.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookHarness.states[idx] as T;
        hookHarness.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [hookHarness.states[idx] as T, setState] as const;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      if (!hookHarness.enabled) return actual.useCallback(fn, deps ?? []);
      const idx = hookHarness.cursor.callback++;
      const entry = hookHarness.callbacks[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        hookHarness.callbacks[idx] = { deps, fn };
      }
      return hookHarness.callbacks[idx]!.fn as T;
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!hookHarness.enabled) return actual.useEffect(fn, deps);
      const idx = hookHarness.cursor.effect++;
      const entry = hookHarness.effects[idx];
      if (!entry) {
        hookHarness.effects[idx] = { deps, pending: fn, cleanup: null };
      } else if (depsChanged(entry.deps, deps)) {
        entry.deps = deps;
        entry.pending = fn;
      }
    },
  };
});

vi.mock('../hosts/HostContext.js', async () => {
  const actual = await vi.importActual<typeof HostContextModule>('../hosts/HostContext.js');
  return {
    ...actual,
    useHostApi: () => (hookHarness.enabled ? ({} as ReturnType<typeof actual.useHostApi>) : actual.useHostApi()),
  };
});

function findReactElement(
  node: unknown,
  predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
): { type: unknown; props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (el.props && predicate({ type: el.type, props: el.props })) {
    return { type: el.type, props: el.props };
  }
  if (el.props && 'children' in el.props) {
    return findReactElement(el.props.children, predicate);
  }
  return null;
}

function makeTranscriptSearchStatus(
  overrides: Partial<TranscriptSearchStatus> = {},
): TranscriptSearchStatus {
  return {
    mode: 'keyword',
    state: 'idle',
    sourceCount: 18,
    chunkCount: 142,
    embeddedCount: 0,
    pendingEmbeddings: 0,
    backfill: {
      pending: 0,
      completed: 4,
      failed: 0,
      running: false,
      lastError: null,
    },
    embeddingConfigured: false,
    embeddingProviderLabel: null,
    embeddingBaseUrl: null,
    embeddingModelId: null,
    embeddingMaxAgeDays: null,
    degradedError: null,
    ...overrides,
  };
}

const baseSettings = {
  backend: 'direct' as const,
  tmuxBin: 'tmux',
  tmuxSocket: 'pocketagent',
  adoptTmuxSocket: '',
  tmuxSessionScopeSlice: '',
};

describe('ProcessBackendSection (PA-275)', () => {
  it('hides the tmux backend option and tmux-only rows on a Windows lite host with a one-line reason', () => {
    const html = renderToStaticMarkup(
      <ProcessBackendSection
        settings={baseSettings}
        hostInfo={{
          platform: 'win32',
          profile: 'lite',
          profileReasons: [WINDOWS_NO_TMUX_REASON],
          processBackends: ['direct'],
          tmuxAdoption: false,
          systemdScope: false,
        }}
        restart={new Set(['backend', 'tmuxBin', 'tmuxSocket', 'adoptTmuxSocket', 'tmuxSessionScopeSlice'])}
        busy={() => false}
        saveNow={vi.fn()}
        saveDebounced={vi.fn()}
      />,
    );

    expect(html).toContain('direct — child of this process');
    expect(html).toContain(WINDOWS_NO_TMUX_REASON);
    expect(html).not.toContain('tmux — survives server restarts');
    expect(html).not.toContain('value="tmux"');
    expect(html).not.toContain('tmux binary');
    expect(html).not.toContain('tmux socket');
    expect(html).not.toContain('Adopt tmux socket');
    expect(html).not.toContain('tmux systemd scope slice');
  });

  it('renders both direct and tmux options plus all tmux rows on a full Linux host with systemd', () => {
    const html = renderToStaticMarkup(
      <ProcessBackendSection
        settings={{ ...baseSettings, backend: 'tmux' }}
        hostInfo={{
          platform: 'linux',
          profile: 'full',
          profileReasons: [],
          processBackends: ['direct', 'tmux'],
          tmuxAdoption: true,
          systemdScope: true,
        }}
        restart={new Set(['backend', 'tmuxBin', 'tmuxSocket', 'adoptTmuxSocket', 'tmuxSessionScopeSlice'])}
        busy={() => false}
        saveNow={vi.fn()}
        saveDebounced={vi.fn()}
      />,
    );

    expect(html).toContain('value="direct"');
    expect(html).toContain('value="tmux"');
    expect(html).toContain('tmux — survives server restarts');
    expect(html).toContain('tmux binary');
    expect(html).toContain('tmux socket');
    expect(html).toContain('Adopt tmux socket');
    expect(html).toContain('tmux systemd scope slice');
    expect(html).toContain('Runs the tmux server');
  });

  it('keeps tmux options on a macOS full host while replacing the systemd scope input with a reason', () => {
    const html = renderToStaticMarkup(
      <ProcessBackendSection
        settings={{ ...baseSettings, backend: 'tmux' }}
        hostInfo={{
          platform: 'darwin',
          profile: 'full',
          profileReasons: [],
          processBackends: ['direct', 'tmux'],
          tmuxAdoption: true,
          systemdScope: false,
        }}
        restart={new Set(['backend', 'tmuxBin', 'tmuxSocket', 'adoptTmuxSocket', 'tmuxSessionScopeSlice'])}
        busy={() => false}
        saveNow={vi.fn()}
        saveDebounced={vi.fn()}
      />,
    );

    expect(html).toContain('value="tmux"');
    expect(html).toContain('Adopt tmux socket');
    expect(html).toContain('only available on Linux hosts with systemd');
    expect(html).not.toContain('Runs the tmux server');
  });

  it('preserves full-feature UI for legacy hosts that omit PA-275 fields', () => {
    const html = renderToStaticMarkup(
      <ProcessBackendSection
        settings={{ ...baseSettings, backend: 'tmux' }}
        hostInfo={{ platform: 'linux' }}
        restart={new Set(['backend', 'tmuxBin', 'tmuxSocket', 'adoptTmuxSocket', 'tmuxSessionScopeSlice'])}
        busy={() => false}
        saveNow={vi.fn()}
        saveDebounced={vi.fn()}
      />,
    );

    expect(html).toContain('value="tmux"');
    expect(html).toContain('Adopt tmux socket');
    expect(html).toContain('Runs the tmux server');
  });
});

describe('DesktopControlSection (PA-278)', () => {
  it('shows explanatory line and disables toggle when helper is not installed with build command', () => {
    const html = renderToStaticMarkup(
      <DesktopControlSection
        enabled={false}
        hostInfo={{
          platform: 'win32',
          desktopControl: {
            available: false,
            enabled: false,
            state: 'not-installed',
            reason: 'Windows desktop helper is not installed. Build it on Windows with: pwsh -File helpers/windows-desktop/build.ps1',
          },
        }}
        busy={false}
        onToggle={vi.fn()}
      />,
    );

    expect(html).toContain('Desktop Control');
    expect(html).toContain('Off by default');
    expect(html).toContain('pwsh -File helpers/windows-desktop/build.ps1');
    expect(html).toContain('disabled=""');
  });

  it('enables the toggle when desktop helper is installed and ready to opt in', () => {
    const html = renderToStaticMarkup(
      <DesktopControlSection
        enabled={false}
        hostInfo={{
          platform: 'win32',
          desktopControl: {
            available: false,
            enabled: false,
            state: 'disabled',
            reason: 'Desktop control is off by default on this host.',
          },
        }}
        busy={false}
        onToggle={vi.fn()}
      />,
    );

    expect(html).toContain('Enable desktop control on this host');
    expect(html).not.toContain('disabled=""');
  });

  it('shows macOS build command when helper is not installed and exact System Settings paths when permission_missing (PA-279)', () => {
    const notInstalledHtml = renderToStaticMarkup(
      <DesktopControlSection
        enabled={false}
        hostInfo={{
          platform: 'darwin',
          desktopControl: {
            available: false,
            enabled: false,
            state: 'not-installed',
            reason:
              'macOS desktop helper is not installed (expected helpers/macos-desktop/dist/pocketagent-desktop-helper). Build it on macOS with: helpers/macos-desktop/build.sh',
          },
        }}
        busy={false}
        onToggle={vi.fn()}
      />,
    );
    expect(notInstalledHtml).toContain('helpers/macos-desktop/build.sh');
    expect(notInstalledHtml).toContain('disabled=""');

    const missingPermHtml = renderToStaticMarkup(
      <DesktopControlSection
        enabled={true}
        hostInfo={{
          platform: 'darwin',
          desktopControl: {
            available: false,
            enabled: true,
            state: 'permission_missing',
            responsibleBinary: '/opt/homebrew/bin/node',
            reason:
              'macOS Screen Recording and Accessibility permission is missing. Add /opt/homebrew/bin/node in System Settings > Privacy & Security > Screen Recording; System Settings > Privacy & Security > Accessibility.',
            missingPermissions: [
              {
                id: 'screen_recording',
                label: 'Screen Recording',
                settingsPath: 'System Settings > Privacy & Security > Screen Recording',
              },
              {
                id: 'accessibility',
                label: 'Accessibility',
                settingsPath: 'System Settings > Privacy & Security > Accessibility',
              },
            ],
          },
        }}
        busy={false}
        onToggle={vi.fn()}
      />,
    );
    expect(missingPermHtml).toContain('Missing macOS permissions');
    expect(missingPermHtml).toContain('/opt/homebrew/bin/node');
    expect(missingPermHtml).toContain('every process or script run by it');
    expect(missingPermHtml).toContain('System Settings &gt; Privacy &amp; Security &gt; Screen Recording');
    expect(missingPermHtml).toContain('System Settings &gt; Privacy &amp; Security &gt; Accessibility');
    expect(missingPermHtml).not.toContain('disabled=""');
  });
});

describe('SessionHolderSection (PA-289)', () => {
  it('shows Not configured when POCKETAGENT_HOLDER_SOCKET is unset and hides Stop all button', () => {
    const html = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        hostInfo={{
          holder: {
            configured: false,
            reachable: false,
            compatible: false,
            version: null,
            protocol: null,
            processCount: 0,
            heldSessions: 0,
            directSessions: 2,
          },
        }}
        busy={false}
        onToggle={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Session Holder');
    expect(html).toContain('Not configured');
    expect(html).toContain('0 held');
    expect(html).toContain('2 direct');
    expect(html).toContain('Keep agents running across restarts');
    expect(html).not.toContain('Stop all held agents');
  });

  it('shows connected holder status, held/direct counts, behaviour notice, and Stop all held agents button', () => {
    const html = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        hostInfo={{
          holder: {
            configured: true,
            reachable: true,
            compatible: true,
            version: '0.1.0',
            protocol: { min: 1, max: 1 },
            processCount: 3,
            heldSessions: 2,
            directSessions: 1,
          },
        }}
        busy={false}
        onToggle={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Connected (0.1.0, protocol v1)');
    expect(html).toContain('3 processes owned by pa-holder');
    expect(html).toContain('2 held');
    expect(html).toContain('1 direct');
    expect(html).toContain('Stopping PocketAgent does not stop held agents');
    expect(html).toContain('Stop all held agents');
    expect(html).not.toContain('disabled=""');
  });

  it('shows Unreachable fallback notice when holder socket cannot be reached', () => {
    const html = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        hostInfo={{
          holder: {
            configured: true,
            reachable: false,
            compatible: false,
            version: null,
            protocol: null,
            processCount: 0,
            heldSessions: 0,
            directSessions: 1,
            error: 'Could not connect to holder socket: ENOENT',
          },
        }}
        busy={false}
        onToggle={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Unreachable');
    expect(html).toContain('ENOENT');
    expect(html).not.toContain('Stop all held agents');
  });

  it('shows Upgrade holder automatically toggle, last upgrade summary, and pending until idle state (PA-292)', () => {
    const upgradedHtml = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        autoUpgradeEnabled={true}
        hostInfo={{
          holder: {
            configured: true,
            reachable: true,
            compatible: true,
            version: '0.4.0',
            protocol: { min: 1, max: 2 },
            processCount: 12,
            heldSessions: 12,
            directSessions: 0,
            upgrade: {
              shippedVersion: '0.4.0',
              pending: false,
              pendingState: null,
              pendingReason: null,
              lastUpgrade: {
                fromVersion: '0.3.0',
                toVersion: '0.4.0',
                processesKept: 12,
                method: 'in_place',
                upgradedAt: 1_700_000_000_000,
              },
            },
          },
        }}
        busy={false}
        autoUpgradeBusy={false}
        onToggle={vi.fn()}
        onToggleAutoUpgrade={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(upgradedHtml).toContain('Upgrade holder automatically');
    expect(upgradedHtml).toContain('0.3.0 → 0.4.0, 12 processes kept');
    expect(upgradedHtml).not.toContain('Holder upgrade pending');

    const pendingIdleHtml = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        autoUpgradeEnabled={true}
        hostInfo={{
          holder: {
            configured: true,
            reachable: true,
            compatible: true,
            version: '0.1.0',
            protocol: { min: 1, max: 1 },
            processCount: 2,
            heldSessions: 2,
            directSessions: 0,
            upgrade: {
              shippedVersion: '0.2.0',
              pending: true,
              pendingState: 'pending_until_idle',
              pendingReason:
                'Holder upgrade pending until idle (0.1.0 → 0.2.0; 2 live processes). Running holder speaks protocol v1.',
              lastUpgrade: null,
            },
          },
        }}
        busy={false}
        autoUpgradeBusy={false}
        onToggle={vi.fn()}
        onToggleAutoUpgrade={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(pendingIdleHtml).toContain('Holder upgrade pending until idle');
    expect(pendingIdleHtml).toContain('0.1.0 → 0.2.0');

    const refusedHtml = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        autoUpgradeEnabled={false}
        hostInfo={{
          holder: {
            configured: true,
            reachable: true,
            compatible: true,
            version: '0.1.9',
            protocol: { min: 1, max: 2 },
            processCount: 1,
            heldSessions: 1,
            directSessions: 0,
            upgrade: {
              shippedVersion: '0.2.0',
              pending: true,
              pendingState: 'refused',
              pendingReason: 'new holder --self-test failed (exit status 1)',
              lastUpgrade: null,
            },
          },
        }}
        busy={false}
        autoUpgradeBusy={false}
        onToggle={vi.fn()}
        onToggleAutoUpgrade={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(refusedHtml).toContain('Holder upgrade pending');
    expect(refusedHtml).toContain('--self-test failed');
  });

  it('shows runner image releases behind as informational text only (PA-293)', () => {
    const html = renderToStaticMarkup(
      <SessionHolderSection
        enabled={true}
        autoUpgradeEnabled={true}
        hostInfo={{
          holder: {
            configured: true,
            reachable: true,
            compatible: true,
            version: '0.3.0',
            protocol: { min: 1, max: 3 },
            processCount: 2,
            heldSessions: 2,
            directSessions: 0,
            supportsPty: true,
            runnerImageVersion: '1.2.0',
            runnerImageReleasesBehind: 3,
          },
        }}
        busy={false}
        autoUpgradeBusy={false}
        onToggle={vi.fn()}
        onToggleAutoUpgrade={vi.fn()}
        onStopAllHeld={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Runner image 3 releases behind');
    expect(html).toContain('1.2.0');
    expect(html).toContain('informational only');
  });
});

describe('ChatTranscriptSearchSection (PA-322)', () => {
  it('renders mode options, local keyword status, backfill count, and hides semantic controls in keyword and off modes', () => {
    const keywordHtml = renderToStaticMarkup(
      <ChatTranscriptSearchSection
        mode="keyword"
        maxAgeDays={null}
        status={makeTranscriptSearchStatus({
          mode: 'keyword',
          sourceCount: 12,
          chunkCount: 84,
          backfill: { pending: 2, completed: 5, failed: 0, running: false, lastError: null },
        })}
        onChangeMode={vi.fn()}
        onChangeMaxAge={vi.fn()}
        onReindex={vi.fn()}
        onRetryEmbeddings={vi.fn()}
      />,
    );

    expect(keywordHtml).toContain('Chat Transcript Search');
    expect(keywordHtml).toContain('Off');
    expect(keywordHtml).toContain('Keyword only (local)');
    expect(keywordHtml).toContain('Keyword + Semantic embeddings');
    expect(keywordHtml).toContain('12 sources · 84 chunks (FTS5)');
    expect(keywordHtml).toContain('Codex/Opencode backfill:');
    expect(keywordHtml).toContain('5');
    expect(keywordHtml).toContain('2 pending');
    expect(keywordHtml).toContain('data-testid="settings-transcript-search-reindex"');
    expect(keywordHtml).not.toContain('data-testid="settings-transcript-search-disclosure"');
    expect(keywordHtml).not.toContain('data-testid="settings-transcript-search-max-age"');
    expect(keywordHtml).not.toContain('data-testid="settings-transcript-search-retry-embeddings"');

    const offHtml = renderToStaticMarkup(
      <ChatTranscriptSearchSection
        mode="off"
        maxAgeDays={null}
        status={makeTranscriptSearchStatus({ mode: 'off', state: 'disabled', sourceCount: 12 })}
        onChangeMode={vi.fn()}
        onChangeMaxAge={vi.fn()}
        onReindex={vi.fn()}
        onRetryEmbeddings={vi.fn()}
      />,
    );
    expect(offHtml).toContain('indexing off');
    expect(offHtml).not.toContain('data-testid="settings-transcript-search-reindex"');
  });

  it('displays explicit provider/base URL/model disclosure, max-age selector, progress, degraded notice, and Retry embeddings when embeddings mode is enabled', () => {
    const configuredHtml = renderToStaticMarkup(
      <ChatTranscriptSearchSection
        mode="embeddings"
        maxAgeDays={90}
        providersHref="#/h/mac01/providers"
        status={makeTranscriptSearchStatus({
          mode: 'embeddings',
          state: 'degraded',
          sourceCount: 25,
          chunkCount: 200,
          embeddedCount: 150,
          pendingEmbeddings: 50,
          backfill: { pending: 0, completed: 7, failed: 1, running: false, lastError: 'codex CLI timed out' },
          embeddingConfigured: true,
          embeddingProviderLabel: 'Gemini Studio',
          embeddingBaseUrl: 'https://generativelanguage.googleapis.com',
          embeddingModelId: 'gemini-embedding-001',
          embeddingMaxAgeDays: 90,
          degradedError: 'Embedding endpoint unavailable (HTTP 503). Using keyword search only.',
        })}
        onChangeMode={vi.fn()}
        onChangeMaxAge={vi.fn()}
        onReindex={vi.fn()}
        onRetryEmbeddings={vi.fn()}
      />,
    );

    expect(configuredHtml).toContain('Gemini Studio');
    expect(configuredHtml).toContain('https://generativelanguage.googleapis.com');
    expect(configuredHtml).toContain('gemini-embedding-001');
    expect(configuredHtml).toContain('href="#/h/mac01/providers"');
    expect(configuredHtml).toContain('All history');
    expect(configuredHtml).toContain('Last 30 days');
    expect(configuredHtml).toContain('Last 90 days');
    expect(configuredHtml).toContain('Last 180 days');
    expect(configuredHtml).toContain('Last 1 year');
    expect(configuredHtml).toContain('25 sources · 150 / 200 chunks embedded (50 pending)');
    expect(configuredHtml).toContain('1 failed (codex CLI timed out)');
    expect(configuredHtml).toContain('Embedding endpoint unavailable (HTTP 503)');
    expect(configuredHtml).toContain('data-testid="settings-transcript-search-reindex"');
    expect(configuredHtml).toContain('data-testid="settings-transcript-search-retry-embeddings"');
  });

  it('shows a calm prompt linking to Providers & Models and disables Retry embeddings when no embedding model is configured', () => {
    const unconfiguredHtml = renderToStaticMarkup(
      <ChatTranscriptSearchSection
        mode="embeddings"
        maxAgeDays={null}
        providersHref="#/providers"
        status={makeTranscriptSearchStatus({
          mode: 'embeddings',
          state: 'degraded',
          embeddingConfigured: false,
          embeddingBaseUrl: null,
          embeddingModelId: null,
          degradedError: 'No embedding provider is configured in Settings → Providers and Models. Using keyword search only.',
        })}
        onChangeMode={vi.fn()}
        onChangeMaxAge={vi.fn()}
        onReindex={vi.fn()}
        onRetryEmbeddings={vi.fn()}
      />,
    );

    expect(unconfiguredHtml).toContain('No embedding model is configured yet');
    expect(unconfiguredHtml).toContain('href="#/providers"');
    expect(unconfiguredHtml).toContain('Settings → Providers and Models');
    expect(unconfiguredHtml).toContain('data-testid="settings-transcript-search-retry-embeddings" disabled=""');
  });

  describe('ChatTranscriptSearchSettingsCard interactive persistence & triggers', () => {
    beforeEach(() => {
      hookHarness.enabled = true;
      resetHookHarness();
    });

    afterEach(() => {
      resetHookHarness();
      hookHarness.enabled = false;
    });

    it('persists mode toggle, persists embedding max age, and triggers Reindex and Retry embeddings', async () => {
      let persistedMode: 'off' | 'keyword' | 'embeddings' = 'keyword';
      let persistedMaxAge: number | null = null;
      const baseStatus = makeTranscriptSearchStatus({
        mode: 'keyword',
        sourceCount: 9,
        chunkCount: 40,
        embeddedCount: 0,
        pendingEmbeddings: 0,
        embeddingConfigured: true,
        embeddingProviderLabel: 'OpenAI',
        embeddingBaseUrl: 'https://api.openai.com/v1',
        embeddingModelId: 'text-embedding-3-small',
      });

      const apiStub = {
        getPlannerSettings: vi.fn(
          async () =>
            ({
              transcriptSearchIndexMode: persistedMode,
              transcriptSearchEmbeddingMaxAgeDays: persistedMaxAge,
            }) as unknown as PlannerSettingsDto,
        ),
        updatePlannerSettings: vi.fn(async (patch: Record<string, unknown>) => {
          if (patch.transcriptSearchIndexMode !== undefined) {
            persistedMode = patch.transcriptSearchIndexMode as 'off' | 'keyword' | 'embeddings';
          }
          if (patch.transcriptSearchEmbeddingMaxAgeDays !== undefined) {
            persistedMaxAge = patch.transcriptSearchEmbeddingMaxAgeDays as number | null;
          }
          return {
            transcriptSearchIndexMode: persistedMode,
            transcriptSearchEmbeddingMaxAgeDays: persistedMaxAge,
          } as unknown as PlannerSettingsDto;
        }),
        getTranscriptSearchStatus: vi.fn(async () => ({
          ...baseStatus,
          mode: persistedMode,
          state: persistedMode === 'embeddings' ? ('degraded' as const) : ('idle' as const),
          embeddingMaxAgeDays: persistedMaxAge,
          degradedError:
            persistedMode === 'embeddings'
              ? 'Embedding endpoint unavailable (503). Using keyword search only.'
              : null,
        })),
        reindexTranscripts: vi.fn(async (reindexMode: 'incremental' | 'full' | 'backfill' | 'embeddings' = 'incremental') => ({
          ok: true as const,
          mode: reindexMode,
          status: {
            ...baseStatus,
            mode: persistedMode,
            state: 'idle' as const,
            embeddedCount: persistedMode === 'embeddings' ? 40 : 0,
            pendingEmbeddings: 0,
            embeddingMaxAgeDays: persistedMaxAge,
            degradedError: null,
          },
        })),
      };

      const renderCard = () => {
        hookHarness.cursor = { state: 0, effect: 0, callback: 0 };
        const el = ChatTranscriptSearchSettingsCard({
          onApiError: vi.fn(),
          apiOverride: apiStub,
          providersHref: '#/providers',
        });
        flushHookEffects();
        return el;
      };

      const flushMicrotasks = async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      };

      // Initial mount loads planner settings + status.
      let cardEl = renderCard();
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.getPlannerSettings).toHaveBeenCalledTimes(1);
      expect(apiStub.getTranscriptSearchStatus).toHaveBeenCalledTimes(1);
      expect(cardEl.props.mode).toBe('keyword');
      expect(cardEl.props.maxAgeDays).toBeNull();

      // 1) Toggle mode to 'embeddings' -> persists via updatePlannerSettings & refreshes status.
      cardEl.props.onChangeMode('embeddings');
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.updatePlannerSettings).toHaveBeenCalledWith({
        transcriptSearchIndexMode: 'embeddings',
      });
      expect(cardEl.props.mode).toBe('embeddings');
      expect(persistedMode).toBe('embeddings');

      // Render section element tree to verify controls invoke callbacks cleanly.
      const sectionTree = ChatTranscriptSearchSection(cardEl.props);
      const maxAgeSelect = findReactElement(
        sectionTree,
        (el) => el.props.testId === 'settings-transcript-search-max-age',
      );
      expect(maxAgeSelect).not.toBeNull();

      // 2) Select 180 days max age -> persists via updatePlannerSettings.
      (maxAgeSelect!.props.onChange as (v: string) => void)('180');
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.updatePlannerSettings).toHaveBeenCalledWith({
        transcriptSearchEmbeddingMaxAgeDays: 180,
      });
      expect(cardEl.props.maxAgeDays).toBe(180);
      expect(persistedMaxAge).toBe(180);

      // Reset max age back to All history (null).
      cardEl.props.onChangeMaxAge(null);
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.updatePlannerSettings).toHaveBeenCalledWith({
        transcriptSearchEmbeddingMaxAgeDays: null,
      });
      expect(cardEl.props.maxAgeDays).toBeNull();

      // 3) Trigger Reindex -> calls reindexTranscripts('incremental').
      const sectionTree2 = ChatTranscriptSearchSection(cardEl.props);
      const reindexBtn = findReactElement(
        sectionTree2,
        (el) => el.props['data-testid'] === 'settings-transcript-search-reindex',
      );
      expect(reindexBtn).not.toBeNull();
      (reindexBtn!.props.onClick as () => void)();
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.reindexTranscripts).toHaveBeenCalledWith('incremental');
      expect(cardEl.props.actionNotice).toBe('Transcript search index refreshed.');

      // 4) Trigger Retry embeddings -> calls reindexTranscripts('embeddings') and clears degraded state.
      const retryBtn = findReactElement(
        ChatTranscriptSearchSection(cardEl.props),
        (el) => el.props['data-testid'] === 'settings-transcript-search-retry-embeddings',
      );
      expect(retryBtn).not.toBeNull();
      (retryBtn!.props.onClick as () => void)();
      await flushMicrotasks();
      cardEl = renderCard();
      expect(apiStub.reindexTranscripts).toHaveBeenCalledWith('embeddings');
      expect(cardEl.props.status?.state).toBe('idle');
      expect(cardEl.props.status?.embeddedCount).toBe(40);
      expect(cardEl.props.status?.degradedError).toBeNull();
    });
  });
});
