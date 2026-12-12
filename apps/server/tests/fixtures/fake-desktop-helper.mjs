#!/usr/bin/env node
/**
 * PA-278: Fake Windows/macOS desktop helper speaking the exact MCP stdio
 * JSON-RPC 2.0 contract defined in docs/desktop-helper-contract.md.
 *
 * Allows full end-to-end integration tests of DesktopHelperService,
 * /mcp/desktop, Pocket Agent desktop_* tools, approval gating, capability
 * reporting, and privacy invariants on Linux and Windows CI without needing
 * a real desktop session or .NET runtime.
 */
import fs from 'node:fs';
import readline from 'node:readline';

const statePathArgIdx = process.argv.indexOf('--state');
const statePath = statePathArgIdx >= 0 ? process.argv[statePathArgIdx + 1] : null;

// Valid 1x1 JPEG and 1x1 PNG base64 fixtures so image-budget dimension parsing accepts them.
const FAKE_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
const FAKE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const leakedPocketAgentEnvKeys = Object.keys(process.env).filter((k) => k.startsWith('POCKETAGENT_'));

function readState() {
  const defaults = {
    mode: 'ready', // 'ready' | 'secure_desktop' | 'session_disconnected' | 'not_on_console' | 'dpi_unaware' | 'permission_missing' | 'screen_locked' | 'login_window' | 'secure_input_enabled' | 'display_asleep'
    missingPermissions: ['screen_recording', 'accessibility'],
    focusedIsPassword: false,
    elevatedWindowId: 'hwnd:0xADMIN01',
    normalWindowId: 'hwnd:0x10042',
    normalWindowTitle: 'Untitled - Notepad',
    buttonName: 'Save',
  };
  if (!statePath) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) };
  } catch {
    return defaults;
  }
}

function buildMissingPermissions(ids) {
  const catalog = {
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
  const list = Array.isArray(ids) ? ids : ['screen_recording', 'accessibility'];
  return list.map((id) => catalog[id]).filter(Boolean);
}

function stateError(state) {
  switch (state.mode) {
    case 'secure_desktop':
      return {
        code: 'secure_desktop',
        message:
          state.secureDesktopMessage ??
          'A UAC prompt or lock screen is active on the Windows secure desktop and needs a person at the machine.',
        hint:
          state.secureDesktopHint ??
          'Unlock the machine or answer the UAC prompt directly at the console.',
      };
    case 'screen_locked':
      return {
        code: 'screen_locked',
        message: 'The macOS screen is locked and needs a person at the machine.',
        hint: 'Unlock the Mac directly at the console before retrying.',
      };
    case 'login_window':
      return {
        code: 'login_window',
        message: 'macOS is currently at the login window; no active user desktop session is available.',
        hint: 'Log in at the Mac console (or enable automatic login) so the LaunchAgent runs in an active Aqua session.',
      };
    case 'secure_input_enabled':
      return {
        code: 'secure_input_enabled',
        message: 'macOS Secure Event Input is enabled (a password field, keychain dialog, or app with Secure Keyboard Entry is active). Keyboard input is refused.',
        hint: 'Ask a person at the machine to complete the secure prompt or disable Secure Keyboard Entry.',
      };
    case 'display_asleep':
      return {
        code: 'display_asleep',
        message: 'The macOS display is asleep and cannot be captured.',
        hint: 'Wake the display or install the LaunchAgent with --keep-awake.',
      };
    case 'permission_missing': {
      const missingPermissions = buildMissingPermissions(state.missingPermissions);
      const names = missingPermissions.map((p) => p.label).join(' and ');
      const paths = missingPermissions.map((p) => `${p.label}: ${p.settingsPath}`).join('; ');
      return {
        code: 'permission_denied',
        message: `macOS ${names} permission is missing for PocketAgent Desktop Helper.`,
        hint: `Grant access in ${paths}.`,
        missingPermissions,
      };
    }
    case 'session_disconnected':
      return {
        code: 'session_disconnected',
        message: 'The interactive Windows session is disconnected (for example after closing an RDP window).',
        hint: 'Use Return to console in Settings -> This Host (POST /api/admin/return-to-console) to restore the console session.',
      };
    case 'not_on_console':
      return {
        code: 'not_on_console',
        message: 'PocketAgent is running in Windows session 0 (service or SSH), which has no interactive desktop.',
        hint: 'Run PocketAgent via the interactive logon task.',
      };
    case 'dpi_unaware':
      return {
        code: 'dpi_unaware',
        message: 'The desktop helper is not Per-Monitor DPI v2 aware; refusing capture and input.',
      };
    case 'action_failed':
      return {
        code: 'action_failed',
        message: state.actionFailedMessage ?? 'Low-level desktop action failed.',
        ...(state.actionFailedHint ? { hint: state.actionFailedHint } : {}),
      };
    default:
      return null;
  }
}

function errResult(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(err) }],
    structuredContent: err,
  };
}

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

const TOOLS = [
  { name: 'desktop_screenshot', readOnlyHint: true },
  { name: 'desktop_list_windows', readOnlyHint: true },
  { name: 'desktop_ui_tree', readOnlyHint: true },
  { name: 'desktop_ui_find', readOnlyHint: true },
  { name: 'desktop_click', readOnlyHint: false },
  { name: 'desktop_move', readOnlyHint: false },
  { name: 'desktop_scroll', readOnlyHint: false },
  { name: 'desktop_type', readOnlyHint: false },
  { name: 'desktop_key', readOnlyHint: false },
  { name: 'desktop_ui_invoke', readOnlyHint: false },
  { name: 'desktop_focus_window', readOnlyHint: false },
];

function handleToolCall(name, args) {
  const state = readState();
  const blocked = stateError(state);
  if (blocked) return errResult(blocked);

  switch (name) {
    case 'desktop_screenshot': {
      const format = args.format === 'png' ? 'png' : 'jpeg';
      const mediaType = format === 'png' ? 'image/png' : 'image/jpeg';
      const shot = {
        mediaType,
        data: format === 'png' ? FAKE_PNG_BASE64 : FAKE_JPEG_BASE64,
        width: 1280,
        height: 800,
        monitorIndex: typeof args.monitor === 'number' ? args.monitor : 0,
        monitorBounds: { x: 0, y: 0, width: 1920, height: 1200 },
        scale: 1280 / 1920,
        bytes: 4096,
        dpiAware: true,
      };
      return {
        content: [
          { type: 'text', text: JSON.stringify({ width: shot.width, height: shot.height, monitorIndex: shot.monitorIndex }) },
          { type: 'image', data: shot.data, mimeType: shot.mediaType },
        ],
        structuredContent: shot,
      };
    }

    case 'desktop_list_windows':
      return okResult({
        windows: [
          {
            id: state.normalWindowId,
            title: state.normalWindowTitle,
            processName: 'Notepad',
            pid: 4120,
            bounds: { x: 100, y: 100, width: 800, height: 600 },
            focused: true,
            minimized: false,
            elevated: false,
          },
          {
            id: state.elevatedWindowId,
            title: 'Administrator: Windows PowerShell',
            processName: 'powershell',
            pid: 5120,
            bounds: { x: 950, y: 100, width: 700, height: 500 },
            focused: false,
            minimized: false,
            elevated: true,
          },
        ],
      });

    case 'desktop_focus_window': {
      if (args.windowId === state.elevatedWindowId) {
        return errResult({
          code: 'target_elevated',
          message:
            state.targetElevatedMessage ??
            'Cannot send input to an elevated (Administrator) window (powershell) from the unelevated desktop helper.',
          hint:
            state.targetElevatedHint ??
            'A person at the machine must interact with elevated windows directly.',
        });
      }
      if (args.windowId !== state.normalWindowId) {
        return errResult({
          code: 'window_not_found',
          message: `Window '${String(args.windowId)}' no longer exists.`,
        });
      }
      return okResult({
        id: state.normalWindowId,
        title: state.normalWindowTitle,
        processName: 'Notepad',
        pid: 4120,
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        focused: true,
        minimized: false,
        elevated: false,
      });
    }

    case 'desktop_ui_tree':
      return okResult({
        windowId: args.windowId || state.normalWindowId,
        windowTitle: state.normalWindowTitle,
        nodeCount: 3,
        truncated: false,
        nodes: [
          {
            ref: 'u1',
            controlType: 'Document',
            name: 'Text Editor',
            bounds: { x: 110, y: 160, width: 780, height: 500 },
            enabled: true,
            patterns: ['set_value', 'focus'],
            value: '',
            depth: 1,
          },
          {
            ref: 'u2',
            controlType: 'Button',
            name: state.buttonName,
            automationId: 'SaveButton',
            bounds: { x: 120, y: 120, width: 64, height: 28 },
            enabled: true,
            patterns: ['invoke', 'focus'],
            depth: 1,
          },
          {
            ref: 'u3',
            controlType: 'Edit',
            name: 'Password',
            automationId: 'PasswordBox',
            bounds: { x: 200, y: 120, width: 160, height: 28 },
            enabled: true,
            isPassword: true,
            patterns: ['focus'],
            value: null,
            depth: 1,
          },
        ],
      });

    case 'desktop_ui_find':
      return okResult({
        windowId: args.windowId || state.normalWindowId,
        windowTitle: state.normalWindowTitle,
        matchCount: 1,
        truncated: false,
        matches: [
          {
            ref: 'u2',
            controlType: 'Button',
            name: args.name || state.buttonName,
            automationId: args.automationId || 'SaveButton',
            bounds: { x: 120, y: 120, width: 64, height: 28 },
            enabled: true,
            patterns: ['invoke', 'focus'],
            depth: 1,
          },
        ],
      });

    case 'desktop_ui_invoke': {
      const ref = String(args.ref ?? '');
      const action = String(args.action ?? 'invoke');
      if (ref === 'u3' && action === 'set_value') {
        return errResult({
          code: 'password_field_refused',
          message: 'Refusing to type into a password field. Ask a person at the machine to enter credentials directly.',
        });
      }
      if (ref !== 'u1' && ref !== 'u2' && ref !== 'u3') {
        return errResult({
          code: 'element_not_found',
          message: `Element ref '${ref}' was not found.`,
        });
      }
      if (action === 'set_value') {
        const val = String(args.value ?? '');
        return okResult({ ok: true, ref, action, charsSet: val.length });
      }
      return okResult({ ok: true, ref, action, controlType: 'Button', name: state.buttonName });
    }

    case 'desktop_click':
    case 'desktop_move':
    case 'desktop_scroll': {
      const x = Number(args.x ?? 0);
      const y = Number(args.y ?? 0);
      // Coordinates inside the simulated elevated window trigger target_elevated (UIPI).
      if (x >= 950 && x <= 1650 && y >= 100 && y <= 600) {
        return errResult({
          code: 'target_elevated',
          message:
            state.targetElevatedMessage ??
            'Cannot send input to an elevated (Administrator) window (powershell) from the unelevated desktop helper.',
          ...(state.targetElevatedHint ? { hint: state.targetElevatedHint } : {}),
        });
      }
      return okResult({ ok: true, x, y, ...(args.button ? { button: args.button } : {}) });
    }

    case 'desktop_type': {
      if (state.focusedIsPassword) {
        return errResult({
          code: 'password_field_refused',
          message: 'Refusing to type into a password field. Ask a person at the machine to enter credentials directly.',
        });
      }
      const text = String(args.text ?? '');
      return okResult({ ok: true, charsTyped: text.length, submitted: args.submit === true });
    }

    case 'desktop_key':
      return okResult({ ok: true, key: String(args.key ?? '') });

    default:
      return errResult({ code: 'invalid_input', message: `Unknown desktop tool '${name}'.` });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    return;
  }
  if (req.id === undefined) return; // notification

  if (req.method === 'initialize') {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-desktop-helper', version: '1.0.0' },
        },
      })}\n`,
    );
    return;
  }

  if (req.method === 'desktop/health') {
    const state = readState();
    const err = stateError(state);
    const mappedState = err
      ? err.code === 'secure_desktop' || err.code === 'screen_locked' || err.code === 'login_window'
        ? 'secure-desktop'
        : err.code === 'session_disconnected'
          ? 'disconnected'
          : err.code === 'not_on_console'
            ? 'not-on-console'
            : err.code === 'permission_denied'
              ? 'permission_missing'
              : 'unavailable'
      : 'ready';
    const result = err
      ? {
          ok: false,
          state: mappedState,
          code: err.code,
          message: err.message,
          hint: err.hint,
          ...(err.missingPermissions ? { missingPermissions: err.missingPermissions } : {}),
          dpiAware: state.mode !== 'dpi_unaware',
          sessionId: state.mode === 'not_on_console' ? 0 : 1,
          integrityLevel: 'medium',
          leakedPocketAgentEnvKeys,
        }
      : {
          ok: true,
          state: 'ready',
          dpiAware: true,
          sessionId: 1,
          integrityLevel: 'medium',
          leakedPocketAgentEnvKeys,
        };
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
    return;
  }

  if (req.method === 'tools/list') {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.name,
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: t.readOnlyHint },
          })),
        },
      })}\n`,
    );
    return;
  }

  if (req.method === 'tools/call') {
    const result = handleToolCall(req.params?.name, req.params?.arguments ?? {});
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
    return;
  }

  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Unknown method ${req.method}` } })}\n`,
  );
});
