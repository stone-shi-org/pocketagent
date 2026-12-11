import type { HostCapabilities, HostInfo } from '@pocketagent/protocol';

/**
 * PA-275: Pure host-profile helpers shared by Settings, Composer, ProjectList,
 * ShellDialog, and HubPage.
 *
 * Every new capability field on `HostInfo` and `HostCapabilities` is optional
 * so an older backend or Hub that predates PA-275 is treated as a legacy
 * full-feature host (never accidentally hiding tmux on a pre-PA-275 Linux box).
 */
export type HostProfileFields = Partial<
  Pick<
    HostInfo & HostCapabilities,
    'platform' | 'profile' | 'profileReasons' | 'processBackends' | 'tmuxAdoption' | 'systemdScope'
  >
>;

export const WINDOWS_NO_TMUX_REASON =
  'Terminal sessions on this host end when the server restarts — no tmux on Windows';

export const MISSING_TMUX_REASON =
  'Terminal sessions on this host end when the server restarts — tmux is not installed on this host';

/** Whether this host supports the `tmux` process backend. Absent field = legacy host = `true`. */
export function hostSupportsTmux(host: HostProfileFields | null | undefined): boolean {
  if (!host) return true;
  if (Array.isArray(host.processBackends)) {
    return host.processBackends.includes('tmux');
  }
  if (host.profile === 'lite') return false;
  return true;
}

/** Whether this host supports adopting foreign tmux panes / creating adoptable tmux sessions. */
export function hostSupportsTmuxAdoption(host: HostProfileFields | null | undefined): boolean {
  if (!host) return true;
  if (typeof host.tmuxAdoption === 'boolean') return host.tmuxAdoption;
  return hostSupportsTmux(host);
}

/** Whether this host supports `tmuxSessionScopeSlice` (`systemd-run --user --scope`). */
export function hostSupportsSystemdScope(host: HostProfileFields | null | undefined): boolean {
  if (!host) return true;
  if (!hostSupportsTmux(host)) return false;
  if (typeof host.systemdScope === 'boolean') return host.systemdScope;
  return true;
}

/** True when the host advertises the `lite` profile (or lacks the `tmux` process backend). */
export function isLiteHost(host: HostProfileFields | null | undefined): boolean {
  if (!host) return false;
  if (host.profile === 'lite') return true;
  if (host.profile === 'full') return false;
  return Array.isArray(host.processBackends) && !host.processBackends.includes('tmux');
}

/** Human-readable reasons why a host is running the `lite` profile (empty on full/legacy hosts). */
export function hostLiteReasons(host: HostProfileFields | null | undefined): string[] {
  if (!isLiteHost(host)) return [];
  if (Array.isArray(host?.profileReasons) && host.profileReasons.length > 0) {
    return host.profileReasons;
  }
  return [host?.platform === 'win32' ? WINDOWS_NO_TMUX_REASON : MISSING_TMUX_REASON];
}

/** One-line reason surfaced wherever tmux is unavailable on this host. */
export function hostTmuxUnavailableReason(host: HostProfileFields | null | undefined): string {
  const reasons = hostLiteReasons(host);
  if (reasons[0]) return reasons[0];
  return host?.platform === 'win32' ? WINDOWS_NO_TMUX_REASON : MISSING_TMUX_REASON;
}

/** One-line reason surfaced when `tmuxSessionScopeSlice` is unavailable on a tmux-capable host. */
export function hostSystemdScopeUnavailableReason(host: HostProfileFields | null | undefined): string {
  if (!hostSupportsTmux(host)) return hostTmuxUnavailableReason(host);
  if (host?.platform === 'darwin') {
    return 'tmux systemd scope slice is only available on Linux hosts with systemd.';
  }
  return 'tmux systemd scope slice requires systemd-run, which is not available on this host.';
}
