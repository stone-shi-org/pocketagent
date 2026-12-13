import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DesktopControlSection, ProcessBackendSection, SessionHolderSection } from './SettingsPage.js';
import { WINDOWS_NO_TMUX_REASON } from '../hosts/host-profile.js';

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
