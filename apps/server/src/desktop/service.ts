import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  DESKTOP_ERROR_CODES,
  DESKTOP_MAX_SCREENSHOT_HEIGHT,
  DESKTOP_MAX_SCREENSHOT_WIDTH,
  DESKTOP_MAX_TREE_DEPTH,
  DESKTOP_MAX_TREE_NODES,
  DESKTOP_MAX_TYPE_CHARS,
  DESKTOP_MCP_TOOL_NAMES,
  DesktopMissingPermission,
  DesktopPermissionId,
  type DesktopControlState,
  type DesktopErrorCode,
  type DesktopMcpToolName,
  type DesktopScreenshotResult,
  type DesktopToolErrorPayload,
  type HostCapabilityDesktopControl,
} from '@pocketagent/protocol';
import { REPO_ROOT } from '../config/index.js';
import { wrapUntrustedFileFence } from '../doc-workspaces/index.js';
import { killProcessTree } from '../process-tree.js';
import { buildChildEnv } from '../sessions/env.js';

/**
 * PA-278 (Windows) & PA-279 (macOS): server-side lifecycle manager and MCP
 * stdio bridge for the native desktop control helper.
 *
 * Security & privacy invariants:
 * - **Off by default:** every tool call refuses with `helper_disabled` until
 *   `desktopControlEnabled` is explicitly turned on in Settings.
 * - **Interactive user session child:** spawned lazily as a direct child of
 *   the server process (`windowsHide: true`, no shell) with `buildChildEnv`
 *   stripping every `POCKETAGENT_*` env var. Never spawned from a service, and
 *   the browser never supplies the executable or argv.
 * - **Stopped when idle / unused:** stopped immediately when the last attached
 *   coding session releases its lease (and no tool call is in flight), after
 *   `idleMs` for Pocket Agent usage, when `desktopControlEnabled` is turned
 *   off, or on server shutdown.
 * - **No logging of frames or typed text:** logger calls emit only lifecycle
 *   events, tool names, durations, ok flags, and typed error codes — NEVER
 *   tool arguments (`text`, `value`, `key`, coordinates), screenshot base64
 *   bytes, or UI tree contents.
 */

export const WINDOWS_HELPER_BUILD_CMD = 'pwsh -File helpers/windows-desktop/build.ps1';
export const MACOS_HELPER_BUILD_CMD = 'helpers/macos-desktop/build.sh';

export const DESKTOP_TOOL_TIMEOUT_MS = 20_000;
export const DESKTOP_INIT_TIMEOUT_MS = 10_000;
export const DESKTOP_DEFAULT_IDLE_MS = 60_000;

const VALID_ERROR_CODES = new Set<string>(DESKTOP_ERROR_CODES);

export interface DesktopToolErrorOptions {
  /** True when `message` came from the native helper over stdio and may contain untrusted window/app text. */
  helperMessage?: boolean;
  /** True when `hint` came from the native helper over stdio and may contain untrusted text. */
  helperHint?: boolean;
}

export class DesktopToolError extends Error {
  readonly code: DesktopErrorCode;
  readonly hint?: string;
  readonly missingPermissions?: DesktopMissingPermission[];
  /** True when `message` originated from the native helper over stdio (untrusted). */
  readonly fromHelperMessage: boolean;
  /** True when `hint` originated from the native helper over stdio (untrusted). */
  readonly fromHelperHint: boolean;

  constructor(
    code: DesktopErrorCode,
    message: string,
    hint?: string,
    missingPermissions?: DesktopMissingPermission[],
    opts?: DesktopToolErrorOptions,
  ) {
    super(message);
    this.name = 'DesktopToolError';
    this.code = code;
    if (hint !== undefined) this.hint = hint;
    if (missingPermissions && missingPermissions.length > 0) {
      this.missingPermissions = missingPermissions;
    }
    this.fromHelperMessage = opts?.helperMessage === true;
    this.fromHelperHint = opts?.helperHint === true;
  }

  /** True if any free-text field on this error originated from the helper process over stdio. */
  get fromHelper(): boolean {
    return this.fromHelperMessage || this.fromHelperHint;
  }

  toPayload(): DesktopToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.missingPermissions?.length ? { missingPermissions: this.missingPermissions } : {}),
    };
  }
}

/**
 * Formats a desktop tool error for agent consumption across both `/mcp/desktop`
 * (`content` and `structuredContent`) and Pocket Agent `desktop_*` planner tools.
 *
 * Security invariant (PA-278 Round 2):
 * - Typed `code` and server-canonicalized `missingPermissions` stay PLAIN so
 *   agents can reliably branch on `secure_desktop`, `target_elevated`,
 *   `password_field_refused`, `permission_denied`, `action_failed`, etc.
 * - Server-generated `message`/`hint` (e.g. `helper_not_installed` build
 *   command, `helper_disabled`, `invalid_input`, macOS `permission_missing`
 *   responsible binary + System Settings paths) stay PLAIN.
 * - Helper-originated `message`/`hint` (which may embed attacker-controlled
 *   window titles, app/process names, or UI text) are wrapped with
 *   `wrapUntrustedFileFence` so prompt-injection text never reaches the model
 *   outside an untrusted-content fence.
 */
export function formatDesktopErrorForAgent(
  err: unknown,
  seed: string,
): DesktopToolErrorPayload {
  if (err instanceof DesktopToolError) {
    const payload = err.toPayload();
    const out: DesktopToolErrorPayload = {
      code: payload.code,
      message: err.fromHelperMessage
        ? wrapUntrustedFileFence('desktop:error-message', payload.message, `${seed}:msg`)
        : payload.message,
    };
    if (payload.hint !== undefined) {
      out.hint = err.fromHelperHint
        ? wrapUntrustedFileFence('desktop:error-hint', payload.hint, `${seed}:hint`)
        : payload.hint;
    }
    if (payload.missingPermissions !== undefined) {
      out.missingPermissions = payload.missingPermissions;
    }
    return out;
  }
  return {
    code: 'action_failed',
    message: err instanceof Error ? err.message : String(err),
  };
}

export interface DesktopHelperSpawnCommand {
  command: string;
  args: readonly string[];
}

export interface DesktopHelperServiceOptions {
  /** Platform override for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Boot-time env override (`POCKETAGENT_DESKTOP_HELPER_BIN`). Never writable via HTTP settings. */
  configuredBin?: string | null;
  /** Live getter for the host-level `desktopControlEnabled` setting (defaults to `false`). */
  isEnabled: () => boolean;
  /** Injectable spawn command for Linux/Windows tests using a fake stdio helper script. */
  spawnCommand?: DesktopHelperSpawnCommand | null;
  /**
   * PA-279 (macOS): override for the responsible parent executable path that macOS
   * TCC attributes grants to (defaults to resolving the topmost launchd child
   * ancestor on darwin, or resolved `process.execPath`). Used in tests.
   */
  responsibleBinaryPath?: string;
  /**
   * PA-279 (macOS): optional injectable parent-process reader for unit-testing
   * wrapper detection (e.g. legacy `caffeinate` LaunchAgent plists) without macOS `ps`.
   */
  readProcessInfo?: (pid: number) => { ppid: number; comm: string } | null;
  /** Idle stop timeout when no coding session holds a lease (ms). 0 disables timer. */
  idleMs?: number;
  /** Request timeout per JSON-RPC call (ms). */
  callTimeoutMs?: number;
  /** Logger (must never receive frames, typed text, or element values). */
  logger?: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
}

interface HelperHealthResult {
  ok: boolean;
  state?: string;
  code?: string;
  message?: string;
  hint?: string;
  missingPermissions?: unknown;
  dpiAware?: boolean;
  sessionId?: number;
  integrityLevel?: string;
  screenRecordingGranted?: boolean;
  accessibilityGranted?: boolean;
  secureInputEnabled?: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export function isDesktopControlSupportedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

export function defaultDesktopHelperCandidates(
  platform: NodeJS.Platform = process.platform,
  configuredBin?: string | null,
): string[] {
  const out: string[] = [];
  if (configuredBin && configuredBin.trim()) {
    out.push(path.resolve(configuredBin.trim()));
  }
  if (platform === 'win32') {
    out.push(
      path.join(REPO_ROOT, 'helpers', 'windows-desktop', 'dist', 'pocketagent-desktop-helper.exe'),
      path.join(REPO_ROOT, 'apps', 'server', 'dist', 'pocketagent-desktop-helper.exe'),
    );
  } else if (platform === 'darwin') {
    out.push(
      path.join(REPO_ROOT, 'helpers', 'macos-desktop', 'dist', 'pocketagent-desktop-helper'),
      path.join(REPO_ROOT, 'apps', 'server', 'dist', 'pocketagent-desktop-helper'),
    );
  }
  return out;
}

export function findDesktopHelperBinary(
  platform: NodeJS.Platform = process.platform,
  configuredBin?: string | null,
): string | null {
  for (const candidate of defaultDesktopHelperCandidates(platform, configuredBin)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function desktopHelperNotInstalledReason(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return (
      `Windows desktop helper is not installed (expected helpers/windows-desktop/dist/pocketagent-desktop-helper.exe). ` +
      `Build it on Windows with: ${WINDOWS_HELPER_BUILD_CMD}`
    );
  }
  if (platform === 'darwin') {
    return (
      `macOS desktop helper is not installed (expected helpers/macos-desktop/dist/pocketagent-desktop-helper). ` +
      `Build it on macOS with: ${MACOS_HELPER_BUILD_CMD}`
    );
  }
  return `Desktop control is only supported on Windows and macOS hosts (this host is ${platform}).`;
}

/**
 * Validates `PATCH /api/settings` for `desktopControlEnabled`.
 * Disabling is always allowed. Enabling returns a clear 400 reason on
 * unsupported platforms or when the helper binary is missing.
 */
export function desktopControlSettingProblem(
  enabled: boolean,
  opts: {
    platform?: NodeJS.Platform;
    configuredBin?: string | null;
    spawnCommand?: DesktopHelperSpawnCommand | null;
  } = {},
): string | null {
  if (!enabled) return null;
  const platform = opts.platform ?? process.platform;
  if (!isDesktopControlSupportedPlatform(platform)) {
    return `Desktop control is only supported on Windows and macOS hosts (this host is ${platform}).`;
  }
  if (opts.spawnCommand) return null;
  const binary = findDesktopHelperBinary(platform, opts.configuredBin);
  if (!binary) {
    return desktopHelperNotInstalledReason(platform);
  }
  return null;
}

const CANONICAL_MISSING_PERMISSIONS: Record<DesktopPermissionId, DesktopMissingPermission> = {
  screen_recording: {
    id: 'screen_recording',
    label: 'Screen Recording',
    settingsPath: 'System Settings > Privacy & Security > Screen Recording',
  },
  accessibility: {
    id: 'accessibility',
    label: 'Accessibility',
    settingsPath: 'System Settings > Privacy & Security > Accessibility',
  },
};

/**
 * Parses helper-reported missing permissions against the closed `DesktopPermissionId`
 * enum and returns server-canonicalized labels and System Settings paths so
 * untrusted helper strings cannot be smuggled into structured permission fields.
 */
function parseMissingPermissions(raw: unknown): DesktopMissingPermission[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<DesktopPermissionId>();
  const out: DesktopMissingPermission[] = [];
  for (const item of raw) {
    const parsed = DesktopMissingPermission.safeParse(item);
    const id = parsed.success
      ? parsed.data.id
      : typeof item === 'object' && item !== null && 'id' in item
        ? DesktopPermissionId.safeParse((item as { id?: unknown }).id).data
        : undefined;
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(CANONICAL_MISSING_PERMISSIONS[id]);
    }
  }
  return out;
}

/**
 * Server-authored canonical capability reason for each desktop error code.
 * Used when building `HostCapabilityDesktopControl.reason` (which surfaces in
 * `/api/capabilities`, `/api/hosts`, `/mcp` `get_capabilities`, Hub Fleet MCP,
 * and Settings/Hub UI) so raw helper-originated text never enters capability
 * cards or reaches models outside an error fence.
 */
function canonicalDesktopStateReason(code: string | undefined): string {
  switch (code) {
    case 'secure_desktop':
      return 'A UAC prompt or lock screen is active on the Windows secure desktop and needs a person at the machine. Unlock the machine or answer the UAC prompt directly at the console.';
    case 'screen_locked':
      return 'The macOS screen is locked and needs a person at the machine. Unlock the Mac directly at the console before retrying.';
    case 'login_window':
      return 'macOS is currently at the login window; no active user desktop session is available. Log in at the Mac console so the LaunchAgent runs in an active Aqua session.';
    case 'session_disconnected':
      return 'The interactive Windows session is disconnected (for example after closing an RDP window). Use Return to console in Settings -> This Host (POST /api/admin/return-to-console) to restore the console session.';
    case 'not_on_console':
      return 'PocketAgent is running in Windows session 0 (service or SSH), which has no interactive desktop. Run PocketAgent via the interactive logon task.';
    case 'dpi_unaware':
      return 'The desktop helper is not Per-Monitor DPI v2 aware; refusing capture and input.';
    case 'secure_input_enabled':
      return 'macOS Secure Event Input is enabled (a password field, keychain dialog, or app with Secure Keyboard Entry is active). Keyboard input is refused until the secure prompt finishes.';
    case 'display_asleep':
      return 'The macOS display is asleep and cannot be captured. Wake the display or install the LaunchAgent with --keep-awake.';
    case 'permission_denied':
      return 'Required OS desktop permissions are missing for the desktop helper.';
    default:
      return 'Desktop helper reported an unavailable desktop session.';
  }
}

function mapErrorCodeToCapabilityState(code: string | undefined): DesktopControlState {
  switch (code) {
    case 'secure_desktop':
    case 'screen_locked':
    case 'login_window':
      return 'secure-desktop';
    case 'session_disconnected':
      return 'disconnected';
    case 'not_on_console':
      return 'not-on-console';
    case 'permission_denied':
      return 'permission_missing';
    case 'helper_not_installed':
      return 'not-installed';
    case 'helper_disabled':
      return 'disabled';
    case 'unsupported_platform':
      return 'unsupported';
    default:
      return 'unavailable';
  }
}

function defaultReadDarwinProcessInfo(pid: number): { ppid: number; comm: string } | null {
  try {
    // On macOS, `ps -ww -o ppid=,comm= -p <pid>` prints the parent PID followed
    // by the executable path without 15-char truncation.
    const out = execFileSync('/bin/ps', ['-ww', '-o', 'ppid=,comm=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(out);
    if (!match?.[1] || !match[2]) return null;
    const ppid = Number.parseInt(match[1], 10);
    const comm = match[2].trim();
    if (!Number.isFinite(ppid) || !comm) return null;
    return { ppid, comm };
  } catch {
    return null;
  }
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Resolves the executable path that macOS TCC attributes Screen Recording and
 * Accessibility grants to for this server process and its stdio desktop helper.
 *
 * - Under the current LaunchAgent (`scripts/macos/pocketagent-launchagent.sh`),
 *   `launchd` (PID 1) launches `node` directly in both normal and `--keep-awake`
 *   modes, so `ppid === 1` and this returns `realpath(process.execPath)`.
 * - If an older LaunchAgent plist still wraps `node` in `/usr/bin/caffeinate`
 *   (or another wrapper launched by `launchd`), walks parent PIDs up to the
 *   direct child of PID 1 and returns that wrapper's executable path honestly.
 */
export function resolveResponsibleBinaryPath(opts: {
  override?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
  pid?: number;
  ppid?: number;
  readProcessInfo?: (pid: number) => { ppid: number; comm: string } | null;
} = {}): string {
  if (opts.override && opts.override.trim()) return opts.override.trim();
  const selfReal = tryRealpath(opts.execPath ?? process.execPath);
  const platform = opts.platform ?? process.platform;
  const ppid = opts.ppid ?? process.ppid;
  if (platform !== 'darwin' || ppid <= 1) {
    return selfReal;
  }

  // Only invoke `/bin/ps` when actually running on macOS (or when a test injects `readProcessInfo`).
  const reader =
    opts.readProcessInfo ?? (process.platform === 'darwin' ? defaultReadDarwinProcessInfo : null);
  if (!reader) return selfReal;

  let curPid = ppid;
  let responsibleComm: string | null = null;
  const visited = new Set<number>([opts.pid ?? process.pid]);
  for (let hop = 0; hop < 16 && curPid > 1; hop++) {
    if (visited.has(curPid)) break;
    visited.add(curPid);
    const info = reader(curPid);
    if (!info) break;
    responsibleComm = info.comm;
    if (info.ppid <= 1) {
      return tryRealpath(responsibleComm);
    }
    curPid = info.ppid;
  }

  return responsibleComm ? tryRealpath(responsibleComm) : selfReal;
}

function buildDarwinPermissionMissingReason(
  responsibleBinary: string,
  missingPermissions: DesktopMissingPermission[],
): string {
  const isCaffeinate = path.basename(responsibleBinary) === 'caffeinate';
  const legacyCaffeinateHint = isCaffeinate
    ? ` (Detected legacy caffeinate wrapper: re-run scripts/macos/pocketagent-launchagent.sh install --keep-awake so node runs directly under launchd instead of granting /usr/bin/caffeinate.)`
    : '';
  const consequence =
    `Because the desktop helper runs as a stdio child under the LaunchAgent, macOS attributes TCC grants to the responsible process (${responsibleBinary}) rather than pocketagent-desktop-helper ` +
    `(security trade-off: granting ${responsibleBinary} gives the same permission to every process or script run by that binary).` +
    legacyCaffeinateHint;

  if (missingPermissions.length === 0) {
    return `macOS desktop permission is missing. Add ${responsibleBinary} in System Settings > Privacy & Security. ${consequence}`;
  }
  const names = missingPermissions.map((p) => p.label).join(' and ');
  const paths = missingPermissions.map((p) => p.settingsPath).join('; ');
  return `macOS ${names} permission is missing. Add ${responsibleBinary} in ${paths}. ${consequence}`;
}

export class DesktopHelperService {
  private readonly platform: NodeJS.Platform;
  private readonly configuredBin: string | null;
  private readonly spawnCommandOverride: DesktopHelperSpawnCommand | null;
  private cachedResponsibleBinary: string | null = null;
  private readonly idleMs: number;
  private readonly callTimeoutMs: number;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private startPromise: Promise<void> | null = null;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly activeSessions = new Set<string>();
  private inFlightCalls = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private lastMeasuredStatus: HostCapabilityDesktopControl | null = null;
  private lastMeasuredAt = 0;
  private activeControlTool: string | null = null;

  constructor(private readonly opts: DesktopHelperServiceOptions) {
    this.platform = opts.platform ?? process.platform;
    this.configuredBin = opts.configuredBin ?? null;
    this.spawnCommandOverride = opts.spawnCommand ?? null;
    this.idleMs = opts.idleMs ?? DESKTOP_DEFAULT_IDLE_MS;
    this.callTimeoutMs = opts.callTimeoutMs ?? DESKTOP_TOOL_TIMEOUT_MS;
  }

  private getResponsibleBinary(): string {
    if (this.cachedResponsibleBinary === null) {
      this.cachedResponsibleBinary = resolveResponsibleBinaryPath({
        override: this.opts.responsibleBinaryPath,
        platform: this.platform,
        readProcessInfo: this.opts.readProcessInfo,
      });
    }
    return this.cachedResponsibleBinary;
  }

  /** Whether the helper child process is currently alive. */
  isRunning(): boolean {
    return this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  /** Number of coding sessions currently holding a desktop MCP lease. */
  activeSessionCount(): number {
    return this.activeSessions.size;
  }

  /** Currently executing tool name if an agent is actively driving the desktop, else null. */
  activeTool(): string | null {
    return this.activeControlTool;
  }

  /**
   * Resolves the spawn command for the helper, or null if unsupported/not installed.
   */
  resolveSpawnCommand(): DesktopHelperSpawnCommand | null {
    if (!isDesktopControlSupportedPlatform(this.platform)) return null;
    if (this.spawnCommandOverride) return this.spawnCommandOverride;
    const bin = findDesktopHelperBinary(this.platform, this.configuredBin);
    if (!bin) return null;
    return { command: bin, args: [] };
  }

  /**
   * Zero-subprocess static status check (used by synchronous `HostInfo`,
   * capability fast paths, and session-creation gating).
   */
  staticStatus(): HostCapabilityDesktopControl {
    const enabled = this.opts.isEnabled();
    if (!isDesktopControlSupportedPlatform(this.platform)) {
      return {
        available: false,
        enabled: false,
        state: 'unsupported',
        reason: `Desktop control is only supported on Windows and macOS hosts (this host is ${this.platform}).`,
      };
    }
    const cmd = this.resolveSpawnCommand();
    if (!cmd) {
      return {
        available: false,
        enabled,
        state: 'not-installed',
        reason: desktopHelperNotInstalledReason(this.platform),
      };
    }
    if (!enabled) {
      return {
        available: false,
        enabled: false,
        state: 'disabled',
        reason: 'Desktop control is off by default on this host. Enable it in Settings → Desktop Control.',
      };
    }
    return {
      available: true,
      enabled: true,
      state: 'ready',
    };
  }

  /**
   * Synchronous status for `HostInfo` (`GET /api/hosts`, `GET /api/projects`):
   * returns the latest measured helper status when enabled and cached, or the
   * static status otherwise (never spawns a subprocess).
   */
  cachedStatus(): HostCapabilityDesktopControl {
    const base = this.staticStatus();
    if (base.state !== 'ready') return base;
    if (this.lastMeasuredStatus && Date.now() - this.lastMeasuredAt < 30_000) {
      return this.lastMeasuredStatus;
    }
    return base;
  }

  /**
   * Measured capability status for `GET /api/capabilities` and Settings probes.
   * Zero subprocesses when unsupported, not installed, or disabled. When
   * enabled and installed, verifies the helper launches and responds to
   * `desktop/health` (and stops it afterward if no session holds a lease).
   */
  async probeStatus(force = false): Promise<HostCapabilityDesktopControl> {
    const base = this.staticStatus();
    if (base.state !== 'ready') {
      this.lastMeasuredStatus = base;
      this.lastMeasuredAt = Date.now();
      return base;
    }
    if (!force && this.lastMeasuredStatus && Date.now() - this.lastMeasuredAt < 10_000) {
      return this.lastMeasuredStatus;
    }

    const wasRunning = this.isRunning();
    try {
      await this.ensureStarted();
      const raw = (await this.sendRpc('desktop/health', {}, DESKTOP_INIT_TIMEOUT_MS)) as HelperHealthResult;
      const missingPermissions = parseMissingPermissions(raw?.missingPermissions);
      const mappedState = mapErrorCodeToCapabilityState(raw?.code);
      const isDarwinPermissionMissing = this.platform === 'darwin' && mappedState === 'permission_missing';
      const responsibleBinary = isDarwinPermissionMissing ? this.getResponsibleBinary() : undefined;
      const measured: HostCapabilityDesktopControl = raw?.ok
        ? { available: true, enabled: true, state: 'ready' }
        : {
            available: false,
            enabled: true,
            state: mappedState,
            reason: isDarwinPermissionMissing && responsibleBinary
              ? buildDarwinPermissionMissingReason(responsibleBinary, missingPermissions)
              : canonicalDesktopStateReason(raw?.code),
            ...(missingPermissions.length > 0 ? { missingPermissions } : {}),
            ...(responsibleBinary ? { responsibleBinary } : {}),
          };
      this.lastMeasuredStatus = measured;
      this.lastMeasuredAt = Date.now();
      return measured;
    } catch (err) {
      const code = err instanceof DesktopToolError ? err.code : 'helper_unavailable';
      const reason =
        err instanceof DesktopToolError && err.fromHelper
          ? canonicalDesktopStateReason(code)
          : err instanceof Error
            ? err.message
            : String(err);
      const measured: HostCapabilityDesktopControl = {
        available: false,
        enabled: true,
        state: mapErrorCodeToCapabilityState(code),
        reason,
      };
      this.lastMeasuredStatus = measured;
      this.lastMeasuredAt = Date.now();
      return measured;
    } finally {
      // Keep the "lazy start, stopped when no session uses it" rule intact:
      // if this probe spun up the helper only to check health and nobody holds
      // a session lease, stop it right away.
      if (!wasRunning && this.activeSessions.size === 0 && this.inFlightCalls === 0) {
        await this.stopHelper();
      }
    }
  }

  /**
   * Validates whether a new opt-in coding session may attach Desktop MCP.
   * Returns `null` when allowed, or a human-readable refusal reason (409).
   */
  attachUnavailableReason(): string | null {
    const st = this.staticStatus();
    if (st.state !== 'ready') {
      return st.reason ?? 'Desktop control is not available on this host.';
    }
    return null;
  }

  /** Records a coding session lease (helper itself still starts lazily on first tool call). */
  acquireSession(sessionId: string): void {
    this.activeSessions.add(sessionId);
    this.clearIdleTimer();
  }

  /** Releases a coding session lease; stops the helper when no session uses it. */
  releaseSession(sessionId: string): void {
    this.activeSessions.delete(sessionId);
    if (this.activeSessions.size === 0 && this.inFlightCalls === 0 && this.isRunning()) {
      void this.stopHelper();
    }
  }

  /** Called when `desktopControlEnabled` is toggled off in Settings. */
  async onDisabled(): Promise<void> {
    this.lastMeasuredStatus = this.staticStatus();
    this.lastMeasuredAt = Date.now();
    await this.stopHelper();
  }

  /**
   * Executes one canonical `desktop_*` tool against the native helper.
   * Starts the helper lazily on first use, enforces `desktopControlEnabled`,
   * translates structured helper errors into `DesktopToolError`, and NEVER
   * logs arguments, typed text, UI tree contents, or screenshot bytes.
   */
  async callTool(toolName: DesktopMcpToolName, args: Record<string, unknown>): Promise<unknown> {
    if (!DESKTOP_MCP_TOOL_NAMES.includes(toolName)) {
      throw new DesktopToolError('invalid_input', `Unknown desktop tool "${toolName}".`);
    }
    const base = this.staticStatus();
    if (base.state !== 'ready') {
      const code: DesktopErrorCode =
        base.state === 'unsupported'
          ? 'unsupported_platform'
          : base.state === 'not-installed'
            ? 'helper_not_installed'
            : 'helper_disabled';
      throw new DesktopToolError(code, base.reason ?? 'Desktop control is unavailable on this host.');
    }

    this.validateToolArgs(toolName, args);

    const started = Date.now();
    this.inFlightCalls++;
    this.clearIdleTimer();
    this.activeControlTool = toolName;
    try {
      await this.ensureStarted();
      const raw = (await this.sendRpc(
        'tools/call',
        { name: toolName, arguments: args },
        this.callTimeoutMs,
      )) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      };

      if (raw?.isError) {
        const parsedErr = this.parseHelperError(raw);
        const darwinResponsible =
          this.platform === 'darwin' && parsedErr.code === 'permission_denied'
            ? this.getResponsibleBinary()
            : undefined;
        const err =
          darwinResponsible
            ? new DesktopToolError(
                parsedErr.code,
                parsedErr.message,
                buildDarwinPermissionMissingReason(
                  darwinResponsible,
                  parsedErr.missingPermissions ?? [],
                ),
                parsedErr.missingPermissions,
                { helperMessage: parsedErr.fromHelperMessage, helperHint: false },
              )
            : parsedErr;
        // Update cached status if the helper just observed a session/desktop state transition.
        if (
          err.code === 'secure_desktop' ||
          err.code === 'screen_locked' ||
          err.code === 'login_window' ||
          err.code === 'session_disconnected' ||
          err.code === 'not_on_console' ||
          err.code === 'permission_denied' ||
          err.code === 'display_asleep' ||
          err.code === 'secure_input_enabled' ||
          err.code === 'dpi_unaware'
        ) {
          this.lastMeasuredStatus = {
            available: false,
            enabled: true,
            state: mapErrorCodeToCapabilityState(err.code),
            reason: darwinResponsible
              ? buildDarwinPermissionMissingReason(
                  darwinResponsible,
                  err.missingPermissions ?? [],
                )
              : canonicalDesktopStateReason(err.code),
            ...(err.missingPermissions?.length ? { missingPermissions: err.missingPermissions } : {}),
            ...(darwinResponsible ? { responsibleBinary: darwinResponsible } : {}),
          };
          this.lastMeasuredAt = Date.now();
        }
        // Privacy invariant: log ONLY tool name, duration, ok flag, and error code.
        this.opts.logger?.info(
          { tool: toolName, durationMs: Date.now() - started, ok: false, errorCode: err.code },
          'desktop helper tool call',
        );
        throw err;
      }

      this.lastMeasuredStatus = { available: true, enabled: true, state: 'ready' };
      this.lastMeasuredAt = Date.now();

      // Privacy invariant: NEVER log args, typed text, UI tree contents, or screenshot bytes.
      this.opts.logger?.info(
        { tool: toolName, durationMs: Date.now() - started, ok: true },
        'desktop helper tool call',
      );

      if (toolName === 'desktop_screenshot') {
        return this.extractScreenshotResult(raw);
      }

      if (raw?.structuredContent !== undefined) {
        return raw.structuredContent;
      }
      const textBlock = raw?.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
      if (textBlock?.text) {
        try {
          return JSON.parse(textBlock.text) as unknown;
        } catch {
          return { text: textBlock.text };
        }
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof DesktopToolError) throw err;
      const wrapped = new DesktopToolError(
        'helper_unavailable',
        err instanceof Error ? err.message : String(err),
      );
      this.opts.logger?.info(
        { tool: toolName, durationMs: Date.now() - started, ok: false, errorCode: wrapped.code },
        'desktop helper tool call',
      );
      throw wrapped;
    } finally {
      this.inFlightCalls = Math.max(0, this.inFlightCalls - 1);
      if (this.inFlightCalls === 0) {
        this.activeControlTool = null;
        if (this.activeSessions.size === 0) {
          this.scheduleIdleStop();
        }
      }
    }
  }

  async closeAll(): Promise<void> {
    this.activeSessions.clear();
    this.clearIdleTimer();
    await this.stopHelper();
  }

  private validateToolArgs(toolName: DesktopMcpToolName, args: Record<string, unknown>): void {
    if (toolName === 'desktop_type') {
      const text = args.text;
      if (typeof text !== 'string' || text.length === 0) {
        throw new DesktopToolError('invalid_input', 'desktop_type requires a non-empty text string.');
      }
      if (text.length > DESKTOP_MAX_TYPE_CHARS) {
        throw new DesktopToolError(
          'invalid_input',
          `desktop_type text exceeds maximum length of ${DESKTOP_MAX_TYPE_CHARS} characters.`,
        );
      }
    } else if (toolName === 'desktop_ui_invoke' && args.action === 'set_value') {
      if (typeof args.value !== 'string') {
        throw new DesktopToolError('invalid_input', 'desktop_ui_invoke with action "set_value" requires a string value.');
      }
      if (args.value.length > DESKTOP_MAX_TYPE_CHARS) {
        throw new DesktopToolError(
          'invalid_input',
          `desktop_ui_invoke value exceeds maximum length of ${DESKTOP_MAX_TYPE_CHARS} characters.`,
        );
      }
    } else if (toolName === 'desktop_screenshot') {
      if (typeof args.maxWidth === 'number' && args.maxWidth > DESKTOP_MAX_SCREENSHOT_WIDTH) {
        args.maxWidth = DESKTOP_MAX_SCREENSHOT_WIDTH;
      }
      if (typeof args.maxHeight === 'number' && args.maxHeight > DESKTOP_MAX_SCREENSHOT_HEIGHT) {
        args.maxHeight = DESKTOP_MAX_SCREENSHOT_HEIGHT;
      }
    } else if (toolName === 'desktop_ui_tree') {
      if (typeof args.maxDepth === 'number' && args.maxDepth > DESKTOP_MAX_TREE_DEPTH) {
        args.maxDepth = DESKTOP_MAX_TREE_DEPTH;
      }
      if (typeof args.maxNodes === 'number' && args.maxNodes > DESKTOP_MAX_TREE_NODES) {
        args.maxNodes = DESKTOP_MAX_TREE_NODES;
      }
    }
  }

  private extractScreenshotResult(raw: {
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  }): DesktopScreenshotResult {
    const sc = raw?.structuredContent as Partial<DesktopScreenshotResult> | undefined;
    if (sc && typeof sc.data === 'string' && (sc.mediaType === 'image/jpeg' || sc.mediaType === 'image/png')) {
      return {
        mediaType: sc.mediaType,
        data: sc.data,
        width: typeof sc.width === 'number' ? sc.width : 0,
        height: typeof sc.height === 'number' ? sc.height : 0,
        monitorIndex: typeof sc.monitorIndex === 'number' ? sc.monitorIndex : 0,
        monitorBounds: sc.monitorBounds ?? { x: 0, y: 0, width: sc.width ?? 0, height: sc.height ?? 0 },
        scale: typeof sc.scale === 'number' ? sc.scale : 1,
        bytes: typeof sc.bytes === 'number' ? sc.bytes : Math.floor((sc.data.length * 3) / 4),
        dpiAware: true,
      };
    }
    const imgBlock = raw?.content?.find((c) => c.type === 'image' && typeof c.data === 'string');
    if (imgBlock?.data) {
      const mediaType = imgBlock.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
      return {
        mediaType,
        data: imgBlock.data,
        width: 0,
        height: 0,
        monitorIndex: 0,
        monitorBounds: { x: 0, y: 0, width: 0, height: 0 },
        scale: 1,
        bytes: Math.floor((imgBlock.data.length * 3) / 4),
        dpiAware: true,
      };
    }
    throw new DesktopToolError('action_failed', 'Desktop helper returned no screenshot image data.');
  }

  private parseHelperError(raw: {
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  }): DesktopToolError {
    let payload: { code?: unknown; message?: unknown; hint?: unknown; missingPermissions?: unknown } | null = null;
    if (raw?.structuredContent && typeof raw.structuredContent === 'object') {
      payload = raw.structuredContent;
    } else {
      const text = raw?.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
      if (text) {
        try {
          payload = JSON.parse(text) as {
            code?: unknown;
            message?: unknown;
            hint?: unknown;
            missingPermissions?: unknown;
          };
        } catch {
          return new DesktopToolError('action_failed', text, undefined, undefined, { helperMessage: true });
        }
      }
    }
    const rawCode = typeof payload?.code === 'string' ? payload.code : 'action_failed';
    const code: DesktopErrorCode = VALID_ERROR_CODES.has(rawCode)
      ? (rawCode as DesktopErrorCode)
      : 'action_failed';
    const hasHelperMessage = typeof payload?.message === 'string' && payload.message.trim().length > 0;
    const message = hasHelperMessage
      ? (payload!.message as string)
      : `Desktop helper returned error "${code}".`;
    const hasHelperHint = typeof payload?.hint === 'string' && payload.hint.trim().length > 0;
    const hint = hasHelperHint ? (payload!.hint as string) : undefined;
    const missingPermissions = parseMissingPermissions(payload?.missingPermissions);
    return new DesktopToolError(code, message, hint, missingPermissions, {
      helperMessage: hasHelperMessage,
      helperHint: hasHelperHint,
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAndInitialize(): Promise<void> {
    const cmd = this.resolveSpawnCommand();
    if (!cmd) {
      throw new DesktopToolError(
        isDesktopControlSupportedPlatform(this.platform) ? 'helper_not_installed' : 'unsupported_platform',
        desktopHelperNotInstalledReason(this.platform),
      );
    }

    const env = buildChildEnv({ cwd: REPO_ROOT });
    const child = spawn(cmd.command, [...cmd.args], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc = child;
    this.opts.logger?.info({ pid: child.pid }, 'desktop helper started');

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', (line) => this.handleStdoutLine(line));

    // Helper stderr carries only minimal lifecycle/error-code lines; drain it
    // without logging raw text so even a rogue helper cannot pollute server logs.
    child.stderr.on('data', () => {
      // Intentionally discarded — privacy invariant.
    });

    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (this.proc === child) {
        this.proc = null;
      }
      if (this.rl === rl) {
        rl.close();
        this.rl = null;
      }
      this.opts.logger?.info({ exitCode, signal }, 'desktop helper exited');
      const err = new DesktopToolError(
        'helper_unavailable',
        `Desktop helper process exited unexpectedly (code=${String(exitCode)}, signal=${String(signal)}).`,
      );
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
    };
    child.once('exit', onExit);
    child.once('error', (spawnErr) => {
      if (this.proc === child) this.proc = null;
      const err = new DesktopToolError(
        'helper_unavailable',
        `Failed to spawn desktop helper: ${spawnErr.message}`,
      );
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
    });

    // MCP initialize handshake
    await this.sendRpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'pocketagent-server', version: '1.0.0' },
      },
      DESKTOP_INIT_TIMEOUT_MS,
    );
    this.sendNotification('notifications/initialized', {});
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      msg = JSON.parse(trimmed) as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    } catch {
      return;
    }
    if (typeof msg.id !== 'number') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const hasHelperMessage = typeof msg.error.message === 'string' && msg.error.message.trim().length > 0;
      entry.reject(
        new DesktopToolError(
          'action_failed',
          hasHelperMessage ? msg.error.message! : 'Desktop helper JSON-RPC error.',
          undefined,
          undefined,
          { helperMessage: hasHelperMessage },
        ),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    const frame = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.proc.stdin.write(`${frame}\n`);
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new DesktopToolError('helper_unavailable', 'Desktop helper process is not running.'));
    }
    const id = this.nextRpcId++;
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DesktopToolError('helper_unavailable', `Desktop helper timed out on "${method}".`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(`${frame}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new DesktopToolError(
            'helper_unavailable',
            `Failed writing to desktop helper: ${(err as Error).message}`,
          ),
        );
      }
    });
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeSessions.size === 0 && this.inFlightCalls === 0) {
        void this.stopHelper();
      }
    }, this.idleMs);
    this.idleTimer.unref();
  }

  async stopHelper(): Promise<void> {
    this.clearIdleTimer();
    const child = this.proc;
    this.proc = null;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new DesktopToolError('helper_unavailable', 'Desktop helper stopped.'));
      this.pending.delete(id);
    }
    if (!child) return;

    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });

    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }

    const grace = new Promise<'timeout'>((resolve) => {
      const t = setTimeout(() => resolve('timeout'), 1500);
      t.unref();
    });
    const outcome = await Promise.race([exited.then(() => 'exited' as const), grace]);
    if (outcome === 'timeout' && child.pid) {
      await killProcessTree(child.pid, {
        signal: 'SIGKILL',
        fallbackKill: () => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        },
      });
    }
  }
}
