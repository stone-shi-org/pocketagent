import { z } from 'zod';

/**
 * PA-278 (Windows) & PA-279 (macOS): shared cross-platform desktop control
 * contract.
 *
 * Agents see ONE interface across Windows (`helpers/windows-desktop`, C#/.NET 8)
 * and macOS (`helpers/macos-desktop`, Swift, PA-279): identical tool names,
 * argument/result shapes, size caps, read-only vs. mutating classification,
 * and typed error codes.
 *
 * Security & privacy posture:
 * - Off by default per host (`RuntimeSettings.desktopControlEnabled = false`).
 * - Per-session opt-in (`CreateSessionRequest.attachDesktopMcp = false`),
 *   disclosed persistently (`SessionInfo.desktopMcpAttached`).
 * - Loopback-only MCP endpoint (`/mcp/desktop`), outside `/api/` so a Hub
 *   never proxies it, separate from `/mcp` so `pam_`/`pah_` remote clients
 *   never reach desktop controls.
 * - Mutating input actions (`desktop_click`, `desktop_move`, `desktop_scroll`,
 *   `desktop_type`, `desktop_key`, `desktop_ui_invoke`, `desktop_focus_window`)
 *   are behind the approval gate. Read-only inspection tools
 *   (`desktop_screenshot`, `desktop_list_windows`, `desktop_ui_tree`,
 *   `desktop_ui_find`) are exempt.
 * - Password fields (`IsPassword` in UIA / secure text fields in AX) are
 *   always refused and redacted.
 * - Frames and typed text are NEVER logged or persisted to disk/SQLite.
 */

export const DESKTOP_PROTOCOL_VERSION = 1;

/**
 * In-memory MCP server name attached to opt-in structured Claude-family
 * sessions (`attachDesktopMcp: true`), mirroring `BROWSER_MCP_SERVER_NAME`
 * (PA-277), `FLEET_MCP_SERVER_NAME` (PA-169), and `NOTES_MCP_SERVER_NAME` (PA-192).
 */
export const DESKTOP_MCP_SERVER_NAME = 'pocketagent-desktop';

/**
 * Loopback-only, session-scoped MCP endpoint serving the desktop toolset
 * exclusively to ephemeral `pad_` tokens bound to one coding-agent session.
 * Outside `/api/` (so a Hub never proxies it) and separate from `/mcp`.
 */
export const DESKTOP_MCP_SERVER_PATH = '/mcp/desktop';

// ---- Size & rate caps ---------------------------------------------------------

export const DESKTOP_MAX_SCREENSHOT_WIDTH = 1280;
export const DESKTOP_MAX_SCREENSHOT_HEIGHT = 1280;
export const DESKTOP_MAX_SCREENSHOT_BYTES = 1_500_000;
export const DESKTOP_DEFAULT_JPEG_QUALITY = 80;
export const DESKTOP_MAX_TYPE_CHARS = 2_000;
export const DESKTOP_DEFAULT_MAX_TREE_DEPTH = 6;
export const DESKTOP_MAX_TREE_DEPTH = 12;
export const DESKTOP_DEFAULT_MAX_TREE_NODES = 250;
export const DESKTOP_MAX_TREE_NODES = 600;

// ---- Tool catalog classification ----------------------------------------------

/** Read-only desktop tools (exempt from the planner approval gate; `readOnlyHint: true`). */
export const DESKTOP_READ_ONLY_TOOL_NAMES = [
  'desktop_screenshot',
  'desktop_list_windows',
  'desktop_ui_tree',
  'desktop_ui_find',
] as const;

/** Mutating desktop input tools (gated by approval; `readOnlyHint: false`). */
export const DESKTOP_MUTATING_TOOL_NAMES = [
  'desktop_click',
  'desktop_move',
  'desktop_scroll',
  'desktop_type',
  'desktop_key',
  'desktop_ui_invoke',
  'desktop_focus_window',
] as const;

/** Closed set of desktop tools exposed to Pocket Agents and opt-in coding-agent sessions. */
export const DESKTOP_MCP_TOOL_NAMES = [
  ...DESKTOP_READ_ONLY_TOOL_NAMES,
  ...DESKTOP_MUTATING_TOOL_NAMES,
] as const;
export type DesktopMcpToolName = (typeof DESKTOP_MCP_TOOL_NAMES)[number];

// ---- Typed error codes --------------------------------------------------------

/**
 * Distinct, typed error codes reported by both Windows (PA-278) and macOS
 * (PA-279) desktop helpers and the PocketAgent server. Every error pairs a
 * machine-readable code with a human-readable sentence suitable for display
 * to both the agent and the UI — never silent drops or generic failures.
 */
export const DESKTOP_ERROR_CODES = [
  /** Windows UAC prompt or lock screen active on the secure desktop (OpenInputDesktop failed or != "Default"). */
  'secure_desktop',
  /** Windows UIPI boundary: target window runs at higher integrity level than the unelevated helper. */
  'target_elevated',
  /** Interactive session is disconnected (e.g. after RDP disconnect); point at PA-273 Return to console / tscon. */
  'session_disconnected',
  /** Helper/server is not in an active interactive console session (e.g. session 0 / SSH / Windows service). */
  'not_on_console',
  /** Helper process is not Per-Monitor DPI v2 aware (should be impossible with app.manifest, asserted at startup). */
  'dpi_unaware',
  /** Target control is a password field (UIA IsPassword / AXSecureTextField); human must enter credentials. */
  'password_field_refused',
  /** macOS (PA-279): Screen Recording or Accessibility TCC permission not granted. */
  'permission_denied',
  /** macOS (PA-279): macOS screen is locked (CGSSessionScreenIsLocked). */
  'screen_locked',
  /** macOS (PA-279): macOS is at the login window (kCGSessionLoginDoneKey is false). */
  'login_window',
  /** macOS (PA-279): macOS Secure Event Input is active (IsSecureEventInputEnabled); keyboard input refused. */
  'secure_input_enabled',
  /** macOS (PA-279): Target or all active displays are asleep (CGDisplayIsAsleep). */
  'display_asleep',
  /** Helper binary is not built/installed on this host. */
  'helper_not_installed',
  /** Host setting `desktopControlEnabled` is false (the default). */
  'helper_disabled',
  /** Helper failed to launch, crashed, or timed out. */
  'helper_unavailable',
  /** Host OS does not support desktop control (e.g. Linux). */
  'unsupported_platform',
  /** Referenced UI element id/ref no longer exists; refresh with desktop_ui_tree/desktop_ui_find. */
  'element_not_found',
  /** Target UI element does not support the requested UIA/AX pattern. */
  'pattern_unsupported',
  /** Target window handle/id no longer exists. */
  'window_not_found',
  /** Invalid tool arguments. */
  'invalid_input',
  /** Low-level OS input or capture call failed. */
  'action_failed',
] as const;

export const DesktopErrorCode = z.enum(DESKTOP_ERROR_CODES);
export type DesktopErrorCode = z.infer<typeof DesktopErrorCode>;

export const DESKTOP_PERMISSION_IDS = [
  'screen_recording',
  'accessibility',
] as const;
export const DesktopPermissionId = z.enum(DESKTOP_PERMISSION_IDS);
export type DesktopPermissionId = z.infer<typeof DesktopPermissionId>;

export const DesktopMissingPermission = z.object({
  /** Stable machine identifier for the missing OS permission. */
  id: DesktopPermissionId,
  /** Human-readable display label (e.g. "Screen Recording", "Accessibility"). */
  label: z.string(),
  /** Exact OS settings path where a person grants this permission (e.g. "System Settings > Privacy & Security > Screen Recording"). */
  settingsPath: z.string(),
});
export type DesktopMissingPermission = z.infer<typeof DesktopMissingPermission>;

export const DesktopToolErrorPayload = z.object({
  code: DesktopErrorCode,
  message: z.string(),
  hint: z.string().optional(),
  /** PA-279 (macOS): missing TCC permissions and exact System Settings paths when `code === 'permission_denied'`. */
  missingPermissions: z.array(DesktopMissingPermission).optional(),
});
export type DesktopToolErrorPayload = z.infer<typeof DesktopToolErrorPayload>;

// ---- Host capability card state -----------------------------------------------

export const DESKTOP_CONTROL_STATES = [
  'ready',
  'not-installed',
  'disabled',
  'unsupported',
  'secure-desktop',
  'disconnected',
  'not-on-console',
  'permission_missing',
  'permission-required',
  'unavailable',
] as const;

export const DesktopControlState = z.enum(DESKTOP_CONTROL_STATES);
export type DesktopControlState = z.infer<typeof DesktopControlState>;

/**
 * Optional capability block on `HostCapabilities` and `HostInfo`.
 * Absent on older hosts (treated as unavailable/not supported).
 */
export const HostCapabilityDesktopControl = z.object({
  /** True only when the host supports desktop control, the helper is installed and enabled, and the session is ready. */
  available: z.boolean(),
  /** Measured or static state of desktop control on this host. */
  state: DesktopControlState,
  /** Whether the operator has opted in via `desktopControlEnabled` in Settings (default false). */
  enabled: z.boolean().optional(),
  /** Human-readable explanation when `state !== 'ready'` (including exact build command for `not-installed`). */
  reason: z.string().optional(),
  /** PA-279 (macOS): missing TCC permissions and exact System Settings paths when `state === 'permission_missing'`. */
  missingPermissions: z.array(DesktopMissingPermission).optional(),
  /**
   * PA-279 (macOS): exact responsible binary path that macOS evaluates TCC grants
   * against (the parent `node` executable run by the LaunchAgent under the current
   * stdio-child process model), surfaced when `state === 'permission_missing'`.
   */
  responsibleBinary: z.string().optional(),
});
export type HostCapabilityDesktopControl = z.infer<typeof HostCapabilityDesktopControl>;

// ---- Shared tool input schemas ------------------------------------------------

const ScreenCoord = z.number().finite().min(-100_000).max(100_000);

export const DesktopBounds = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
});
export type DesktopBounds = z.infer<typeof DesktopBounds>;

export const DesktopScreenshotInput = z.object({
  /** Zero-based monitor index from `monitors` / OS order; omits or -1 captures the primary monitor. */
  monitor: z.number().int().min(0).max(15).optional(),
  /** Image encoding format (default `jpeg` for lower bandwidth). */
  format: z.enum(['jpeg', 'png']).optional(),
  /** JPEG quality 30–95 (default 80). Ignored for PNG. */
  quality: z.number().int().min(30).max(95).optional(),
  /** Maximum width in pixels after scaling (default/max 1280). */
  maxWidth: z.number().int().min(160).max(DESKTOP_MAX_SCREENSHOT_WIDTH).optional(),
  /** Maximum height in pixels after scaling (default/max 1280). */
  maxHeight: z.number().int().min(160).max(DESKTOP_MAX_SCREENSHOT_HEIGHT).optional(),
});
export type DesktopScreenshotInput = z.infer<typeof DesktopScreenshotInput>;

export const DesktopClickInput = z.object({
  /** Physical screen X coordinate (matching screenshot `originX + px / scaleX` or UIA bounds center). */
  x: ScreenCoord,
  /** Physical screen Y coordinate (matching screenshot `originY + py / scaleY` or UIA bounds center). */
  y: ScreenCoord,
  button: z.enum(['left', 'right', 'middle']).optional(),
  clickCount: z.number().int().min(1).max(3).optional(),
});
export type DesktopClickInput = z.infer<typeof DesktopClickInput>;

export const DesktopMoveInput = z.object({
  x: ScreenCoord,
  y: ScreenCoord,
});
export type DesktopMoveInput = z.infer<typeof DesktopMoveInput>;

export const DesktopScrollInput = z.object({
  x: ScreenCoord.optional(),
  y: ScreenCoord.optional(),
  /** Horizontal scroll notches/delta (positive = right, negative = left). */
  deltaX: z.number().finite().min(-5000).max(5000).optional(),
  /** Vertical scroll notches/delta (positive = down, negative = up). */
  deltaY: z.number().finite().min(-5000).max(5000).optional(),
});
export type DesktopScrollInput = z.infer<typeof DesktopScrollInput>;

export const DesktopTypeInput = z.object({
  /** Unicode text to type into the currently focused control. Refused on password fields. */
  text: z.string().min(1).max(DESKTOP_MAX_TYPE_CHARS),
  /** Press Enter/Return after typing (default false). */
  submit: z.boolean().optional(),
});
export type DesktopTypeInput = z.infer<typeof DesktopTypeInput>;

export const DesktopKeyInput = z.object({
  /**
   * Key name or chord such as `"Return"`, `"Tab"`, `"Escape"`, `"Backspace"`,
   * `"Delete"`, `"Up"`, `"Down"`, `"Left"`, `"Right"`, `"F5"`, `"Ctrl+S"`,
   * `"Alt+F4"`, `"Ctrl+Shift+P"`, `"Win+D"` / `"Cmd+Space"`.
   */
  key: z.string().min(1).max(64),
});
export type DesktopKeyInput = z.infer<typeof DesktopKeyInput>;

export const DesktopListWindowsInput = z.object({
  /** Include minimized windows (default false). */
  includeMinimized: z.boolean().optional(),
});
export type DesktopListWindowsInput = z.infer<typeof DesktopListWindowsInput>;

export const DesktopFocusWindowInput = z.object({
  /** Opaque window identifier returned by `desktop_list_windows` (e.g. `"hwnd:0x001204A0"`). */
  windowId: z.string().min(1).max(128),
});
export type DesktopFocusWindowInput = z.infer<typeof DesktopFocusWindowInput>;

export const DesktopUiTreeInput = z.object({
  /** Window identifier from `desktop_list_windows`. Omit to inspect the foreground window. */
  windowId: z.string().min(1).max(128).optional(),
  /** Maximum UI tree depth (default 6, max 12). */
  maxDepth: z.number().int().min(1).max(DESKTOP_MAX_TREE_DEPTH).optional(),
  /** Maximum elements returned (default 250, max 600). */
  maxNodes: z.number().int().min(1).max(DESKTOP_MAX_TREE_NODES).optional(),
});
export type DesktopUiTreeInput = z.infer<typeof DesktopUiTreeInput>;

export const DesktopUiFindInput = z.object({
  /** Window identifier from `desktop_list_windows`. Omit to search the foreground window. */
  windowId: z.string().min(1).max(128).optional(),
  /** Case-insensitive substring match against element name. */
  name: z.string().max(256).optional(),
  /** Control type / role filter (e.g. `"Button"`, `"Edit"`, `"Document"`, `"MenuItem"`, `"CheckBox"`). */
  controlType: z.string().max(64).optional(),
  /** Exact automationId / accessibility identifier filter. */
  automationId: z.string().max(256).optional(),
  /** Maximum matches returned (default 50, max 200). */
  maxResults: z.number().int().min(1).max(200).optional(),
});
export type DesktopUiFindInput = z.infer<typeof DesktopUiFindInput>;

export const DESKTOP_UI_INVOKE_ACTIONS = [
  'invoke',
  'set_value',
  'toggle',
  'expand',
  'collapse',
  'select',
  'focus',
] as const;
export const DesktopUiInvokeAction = z.enum(DESKTOP_UI_INVOKE_ACTIONS);
export type DesktopUiInvokeAction = z.infer<typeof DesktopUiInvokeAction>;

export const DesktopUiInvokeInput = z.object({
  /** Short element ref from `desktop_ui_tree` or `desktop_ui_find` (e.g. `"u12"`). */
  ref: z.string().min(1).max(32),
  /** UI Automation / Accessibility pattern action to execute (default `"invoke"`). */
  action: DesktopUiInvokeAction.optional(),
  /** Text value for `action: "set_value"`. Refused on password fields. */
  value: z.string().max(DESKTOP_MAX_TYPE_CHARS).optional(),
});
export type DesktopUiInvokeInput = z.infer<typeof DesktopUiInvokeInput>;

// ---- Shared tool output schemas -----------------------------------------------

export const DesktopWindowInfo = z.object({
  id: z.string(),
  title: z.string(),
  processName: z.string(),
  pid: z.number().int().nonnegative(),
  bounds: DesktopBounds,
  focused: z.boolean(),
  minimized: z.boolean(),
  /** True when the window runs at a higher integrity level than the helper (UIPI blocks input). */
  elevated: z.boolean().optional(),
});
export type DesktopWindowInfo = z.infer<typeof DesktopWindowInfo>;

export const DesktopUiNode = z.object({
  ref: z.string(),
  controlType: z.string(),
  name: z.string(),
  automationId: z.string().optional(),
  bounds: DesktopBounds.optional(),
  enabled: z.boolean(),
  /** True when the control is a password field; `value` is always omitted/null and input is refused. */
  isPassword: z.boolean().optional(),
  /** Supported pattern actions on this element (e.g. `['invoke', 'focus']`, `['set_value']`). */
  patterns: z.array(DesktopUiInvokeAction),
  /** Current text value when non-password and readable, truncated. */
  value: z.string().nullable().optional(),
  depth: z.number().int().nonnegative(),
});
export type DesktopUiNode = z.infer<typeof DesktopUiNode>;

export const DesktopScreenshotResult = z.object({
  mediaType: z.enum(['image/jpeg', 'image/png']),
  data: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Physical monitor bounds in virtual desktop coordinates, for mapping screenshot pixels back to screen coords. */
  monitorIndex: z.number().int().nonnegative(),
  monitorBounds: DesktopBounds,
  /** Ratio `imageWidth / monitorBounds.width` (and `imageHeight / monitorBounds.height`). */
  scale: z.number().positive(),
  bytes: z.number().int().nonnegative(),
  dpiAware: z.literal(true),
});
export type DesktopScreenshotResult = z.infer<typeof DesktopScreenshotResult>;
