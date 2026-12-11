import { describe, expect, it } from 'vitest';
import {
  MISSING_TMUX_REASON,
  WINDOWS_NO_TMUX_REASON,
  hostLiteReasons,
  hostSupportsSystemdScope,
  hostSupportsTmux,
  hostSupportsTmuxAdoption,
  hostSystemdScopeUnavailableReason,
  hostTmuxUnavailableReason,
  isLiteHost,
} from './host-profile.js';

describe('host-profile helpers (PA-275)', () => {
  it('treats omitted fields as a legacy full-feature host', () => {
    expect(hostSupportsTmux(null)).toBe(true);
    expect(hostSupportsTmux({})).toBe(true);
    expect(hostSupportsTmuxAdoption({})).toBe(true);
    expect(hostSupportsSystemdScope({})).toBe(true);
    expect(isLiteHost({})).toBe(false);
    expect(hostLiteReasons({})).toEqual([]);
  });

  it('recognizes a Windows lite host', () => {
    const winHost = {
      platform: 'win32',
      profile: 'lite' as const,
      profileReasons: [WINDOWS_NO_TMUX_REASON],
      processBackends: ['direct' as const],
      tmuxAdoption: false,
      systemdScope: false,
    };
    expect(isLiteHost(winHost)).toBe(true);
    expect(hostSupportsTmux(winHost)).toBe(false);
    expect(hostSupportsTmuxAdoption(winHost)).toBe(false);
    expect(hostSupportsSystemdScope(winHost)).toBe(false);
    expect(hostLiteReasons(winHost)).toEqual([WINDOWS_NO_TMUX_REASON]);
    expect(hostTmuxUnavailableReason(winHost)).toBe(WINDOWS_NO_TMUX_REASON);
  });

  it('recognizes a Linux host without tmux as lite with non-Windows reason', () => {
    const linuxNoTmux = {
      platform: 'linux',
      profile: 'lite' as const,
      processBackends: ['direct' as const],
      tmuxAdoption: false,
      systemdScope: false,
    };
    expect(isLiteHost(linuxNoTmux)).toBe(true);
    expect(hostSupportsTmux(linuxNoTmux)).toBe(false);
    expect(hostLiteReasons(linuxNoTmux)).toEqual([MISSING_TMUX_REASON]);
  });

  it('recognizes a full Linux host and distinguishes systemdScope on macOS/containers', () => {
    const linuxFull = {
      platform: 'linux',
      profile: 'full' as const,
      profileReasons: [],
      processBackends: ['direct' as const, 'tmux' as const],
      tmuxAdoption: true,
      systemdScope: true,
    };
    expect(isLiteHost(linuxFull)).toBe(false);
    expect(hostSupportsTmux(linuxFull)).toBe(true);
    expect(hostSupportsTmuxAdoption(linuxFull)).toBe(true);
    expect(hostSupportsSystemdScope(linuxFull)).toBe(true);

    const macFull = {
      platform: 'darwin',
      profile: 'full' as const,
      profileReasons: [],
      processBackends: ['direct' as const, 'tmux' as const],
      tmuxAdoption: true,
      systemdScope: false,
    };
    expect(isLiteHost(macFull)).toBe(false);
    expect(hostSupportsTmux(macFull)).toBe(true);
    expect(hostSupportsTmuxAdoption(macFull)).toBe(true);
    expect(hostSupportsSystemdScope(macFull)).toBe(false);
    expect(hostSystemdScopeUnavailableReason(macFull)).toMatch(/only available on Linux/i);
  });
});
