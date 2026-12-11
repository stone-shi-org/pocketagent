import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProcessBackendSection } from './SettingsPage.js';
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
