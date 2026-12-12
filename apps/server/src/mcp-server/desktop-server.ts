import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createMcpHandler,
  fromJsonSchema,
  isInitializeRequest,
  isLegacyRequest,
  McpServer,
  SUPPORTED_PROTOCOL_VERSIONS,
  WebStandardStreamableHTTPServerTransport,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod';
import {
  DESKTOP_DEFAULT_MAX_TREE_DEPTH,
  DESKTOP_DEFAULT_MAX_TREE_NODES,
  DESKTOP_MAX_SCREENSHOT_HEIGHT,
  DESKTOP_MAX_SCREENSHOT_WIDTH,
  DESKTOP_MAX_TREE_DEPTH,
  DESKTOP_MAX_TREE_NODES,
  DESKTOP_MAX_TYPE_CHARS,
  DESKTOP_MCP_SERVER_NAME,
  DESKTOP_UI_INVOKE_ACTIONS,
  MCP_MODERN_PROTOCOL_VERSIONS,
  type DesktopMcpToolName,
  type DesktopScreenshotResult,
  type McpProtocolEra,
} from '@pocketagent/protocol';
import { formatDesktopErrorForAgent, type DesktopHelperService } from '../desktop/service.js';
import { wrapUntrustedFileFence } from '../doc-workspaces/index.js';
import type { DesktopMcpPrincipal } from './desktop-attach.js';

/**
 * PA-278: dedicated loopback-only Streamable HTTP MCP server exposing the
 * desktop control toolset exclusively to opt-in coding-agent sessions holding
 * a session-bound `pad_` ephemeral token (mirroring `BrowserMcpServerService`
 * from PA-277).
 *
 * Security & privacy posture:
 * - Strictly separate from `McpServerService` (`/mcp`) and `MCP_TOOLS`: remote
 *   MCP clients (`pam_`, `pah_`) never reach this handler (`app.ts` refuses
 *   them with 401 and refuses non-loopback IPs with 403).
 * - Mutating input tools declare `readOnlyHint: false`; read-only inspection
 *   tools (`desktop_screenshot`, `desktop_list_windows`, `desktop_ui_tree`,
 *   `desktop_ui_find`) declare `readOnlyHint: true`. In structured Claude
 *   sessions, tool calls flow through `canUseTool` → `StructuredSession.requestPermission`.
 * - Nothing here logs tool arguments, typed text, UI tree contents, or
 *   screenshot bytes — only tool name, session id, era, duration, ok, and
 *   typed error code.
 */

const IDLE_TTL_MS = 30 * 60_000;
const MAX_SESSIONS_PER_PRINCIPAL = 4;
const SWEEP_INTERVAL_MS = 60_000;

const SUPPORTED_VERSIONS: readonly string[] = [
  ...MCP_MODERN_PROTOCOL_VERSIONS,
  ...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => !MCP_MODERN_PROTOCOL_VERSIONS.includes(v)),
];

interface LegacyDesktopSessionEntry {
  id: string;
  principalId: string;
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
}

interface DesktopMcpToolDef {
  name: DesktopMcpToolName;
  title: string;
  description: string;
  input: z.ZodRawShape;
  readOnly: boolean;
  handler: (
    desktop: DesktopHelperService,
    principal: DesktopMcpPrincipal,
    args: Record<string, unknown>,
  ) => Promise<DesktopMcpToolResponse>;
}

type DesktopMcpToolResponse =
  | { kind: 'json'; value: Record<string, unknown> }
  | { kind: 'image'; text: string; mediaType: 'image/jpeg' | 'image/png'; data: string };

const Coord = z.number().finite().min(-100_000).max(100_000);

const DESKTOP_MCP_TOOLS: readonly DesktopMcpToolDef[] = [
  {
    name: 'desktop_screenshot',
    title: 'Capture desktop screenshot',
    description:
      'Capture a scaled, size-capped JPEG or PNG screenshot of one monitor (default primary). ' +
      'Prefer desktop_ui_tree / desktop_ui_find first for native controls. Reports secure_desktop / ' +
      'screen_locked / login_window / display_asleep / permission_denied / session_disconnected / not_on_console honestly when the desktop cannot be captured.',
    input: {
      monitor: z.number().int().min(0).max(15).optional().describe('Zero-based monitor index (omit for primary).'),
      format: z.enum(['jpeg', 'png']).optional().describe('Image format (default jpeg).'),
      quality: z.number().int().min(30).max(95).optional().describe('JPEG quality 30–95 (default 80).'),
      maxWidth: z.number().int().min(160).max(DESKTOP_MAX_SCREENSHOT_WIDTH).optional(),
      maxHeight: z.number().int().min(160).max(DESKTOP_MAX_SCREENSHOT_HEIGHT).optional(),
    },
    readOnly: true,
    async handler(desktop, _principal, args) {
      const shot = (await desktop.callTool('desktop_screenshot', args)) as DesktopScreenshotResult;
      return {
        kind: 'image',
        text:
          `Desktop screenshot (monitor ${shot.monitorIndex}, ${shot.width}×${shot.height}, ` +
          `monitorBounds=(${shot.monitorBounds.x},${shot.monitorBounds.y},${shot.monitorBounds.width}×${shot.monitorBounds.height}), ` +
          `scale=${shot.scale.toFixed(4)}, ${Math.max(1, Math.round(shot.bytes / 1024))} KB).`,
        mediaType: shot.mediaType,
        data: shot.data,
      };
    },
  },
  {
    name: 'desktop_list_windows',
    title: 'List visible desktop windows',
    description:
      'List visible top-level desktop windows with id, title, processName, pid, physical bounds, focused state, and elevated (UIPI) flag.',
    input: {
      includeMinimized: z.boolean().optional().describe('Include minimized windows (default false).'),
    },
    readOnly: true,
    async handler(desktop, principal, args) {
      const raw = (await desktop.callTool('desktop_list_windows', args)) as Record<string, unknown>;
      const windowCount = Array.isArray(raw.windows) ? raw.windows.length : 0;
      const fenced = wrapUntrustedFileFence(
        'desktop:windows',
        JSON.stringify(raw, null, 2),
        `desktop-windows:${principal.sessionId}`,
      );
      // Never return raw window titles/process names outside the untrusted fence.
      return { kind: 'json', value: { windowCount, windows: fenced } };
    },
  },
  {
    name: 'desktop_ui_tree',
    title: 'Inspect window UI Automation tree',
    description:
      'Walk the native UI Automation / Accessibility tree for a window (default foreground), returning short element refs ' +
      '(u1, u2, …), control types, names, bounds, and supported patterns. Password values are always redacted.',
    input: {
      windowId: z.string().min(1).max(128).optional().describe('Window id from desktop_list_windows (omit for foreground).'),
      maxDepth: z.number().int().min(1).max(DESKTOP_MAX_TREE_DEPTH).optional().describe(`Max depth (default ${DESKTOP_DEFAULT_MAX_TREE_DEPTH}).`),
      maxNodes: z.number().int().min(1).max(DESKTOP_MAX_TREE_NODES).optional().describe(`Max nodes (default ${DESKTOP_DEFAULT_MAX_TREE_NODES}).`),
    },
    readOnly: true,
    async handler(desktop, principal, args) {
      const raw = (await desktop.callTool('desktop_ui_tree', args)) as Record<string, unknown>;
      const fenced = wrapUntrustedFileFence(
        `desktop:ui-tree:${String(raw.windowId ?? 'foreground')}`,
        JSON.stringify(raw, null, 2),
        `desktop-ui-tree:${principal.sessionId}`,
      );
      return {
        kind: 'json',
        value: {
          windowId: raw.windowId,
          nodeCount: raw.nodeCount,
          truncated: raw.truncated,
          tree: fenced,
        },
      };
    },
  },
  {
    name: 'desktop_ui_find',
    title: 'Find UI Automation elements',
    description:
      'Find matching UI elements in a window (default foreground) by name substring, controlType, and/or automationId. ' +
      'Returns short refs (u1, u2, …) usable with desktop_ui_invoke.',
    input: {
      windowId: z.string().min(1).max(128).optional(),
      name: z.string().max(256).optional(),
      controlType: z.string().max(64).optional(),
      automationId: z.string().max(256).optional(),
      maxResults: z.number().int().min(1).max(200).optional(),
    },
    readOnly: true,
    async handler(desktop, principal, args) {
      const raw = (await desktop.callTool('desktop_ui_find', args)) as Record<string, unknown>;
      const fenced = wrapUntrustedFileFence(
        `desktop:ui-find:${String(raw.windowId ?? 'foreground')}`,
        JSON.stringify(raw, null, 2),
        `desktop-ui-find:${principal.sessionId}`,
      );
      return {
        kind: 'json',
        value: {
          windowId: raw.windowId,
          matchCount: raw.matchCount,
          truncated: raw.truncated,
          matches: fenced,
        },
      };
    },
  },
  {
    name: 'desktop_click',
    title: 'Click at physical screen coordinates',
    description:
      'Click at physical virtual-desktop pixel coordinates (x, y). Prefer desktop_ui_invoke when a UIA pattern is available. ' +
      'Refuses elevated (UIPI) windows and secure desktop with distinct typed errors.',
    input: {
      x: Coord,
      y: Coord,
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
    },
    readOnly: false,
    async handler(desktop, _principal, args) {
      const value = (await desktop.callTool('desktop_click', args)) as Record<string, unknown>;
      return { kind: 'json', value };
    },
  },
  {
    name: 'desktop_move',
    title: 'Move mouse pointer',
    description: 'Move the mouse pointer to physical virtual-desktop pixel coordinates (x, y).',
    input: {
      x: Coord,
      y: Coord,
    },
    readOnly: false,
    async handler(desktop, _principal, args) {
      const value = (await desktop.callTool('desktop_move', args)) as Record<string, unknown>;
      return { kind: 'json', value };
    },
  },
  {
    name: 'desktop_scroll',
    title: 'Scroll mouse wheel',
    description: 'Scroll vertically (deltaY: positive down) and/or horizontally (deltaX: positive right) at optional (x, y).',
    input: {
      x: Coord.optional(),
      y: Coord.optional(),
      deltaX: z.number().finite().min(-5000).max(5000).optional(),
      deltaY: z.number().finite().min(-5000).max(5000).optional(),
    },
    readOnly: false,
    async handler(desktop, _principal, args) {
      const value = (await desktop.callTool('desktop_scroll', args)) as Record<string, unknown>;
      return { kind: 'json', value };
    },
  },
  {
    name: 'desktop_type',
    title: 'Type Unicode text',
    description:
      `Type Unicode text (max ${DESKTOP_MAX_TYPE_CHARS} chars) into the focused control. ` +
      'Refuses password fields (UIA IsPassword / AXSecureTextField) and macOS Secure Event Input — ask a person at the machine to enter credentials.',
    input: {
      text: z.string().min(1).max(DESKTOP_MAX_TYPE_CHARS),
      submit: z.boolean().optional(),
      // Windows only: "auto" pastes via the clipboard (restored afterwards); "keys" types key by key.
      method: z.enum(['auto', 'keys']).optional(),
    },
    readOnly: false,
    async handler(desktop, _principal, args) {
      const value = (await desktop.callTool('desktop_type', args)) as Record<string, unknown>;
      return { kind: 'json', value };
    },
  },
  {
    name: 'desktop_key',
    title: 'Press key or shortcut chord',
    description: 'Press a key or chord such as "Return", "Tab", "Escape", "Ctrl+S", "Alt+F4", or "Ctrl+Shift+P".',
    input: {
      key: z.string().min(1).max(64),
    },
    readOnly: false,
    async handler(desktop, _principal, args) {
      const value = (await desktop.callTool('desktop_key', args)) as Record<string, unknown>;
      return { kind: 'json', value };
    },
  },
  {
    name: 'desktop_ui_invoke',
    title: 'Invoke UI Automation pattern on element',
    description:
      'Execute a UI Automation / Accessibility pattern on an element ref from desktop_ui_tree / desktop_ui_find ' +
      '(invoke, set_value, toggle, expand, collapse, select, focus). Prefer this over pixel clicks. Refuses set_value on password fields.',
    input: {
      ref: z.string().min(1).max(32),
      action: z.enum(DESKTOP_UI_INVOKE_ACTIONS).optional(),
      value: z.string().max(DESKTOP_MAX_TYPE_CHARS).optional(),
    },
    readOnly: false,
    async handler(desktop, principal, args) {
      const value = (await desktop.callTool('desktop_ui_invoke', args)) as Record<string, unknown>;
      const fenced = wrapUntrustedFileFence(
        `desktop:ui-invoke:${String(value.ref ?? args.ref ?? 'element')}`,
        JSON.stringify(value, null, 2),
        `desktop-ui-invoke:${principal.sessionId}`,
      );
      // Element names come from untrusted apps/web pages — keep them strictly inside the fence.
      return {
        kind: 'json',
        value: {
          ok: value.ok ?? true,
          ref: value.ref ?? args.ref,
          action: value.action ?? args.action ?? 'invoke',
          result: fenced,
        },
      };
    },
  },
  {
    name: 'desktop_focus_window',
    title: 'Focus desktop window',
    description: 'Bring a window returned by desktop_list_windows to the foreground.',
    input: {
      windowId: z.string().min(1).max(128),
    },
    readOnly: false,
    async handler(desktop, principal, args) {
      const value = (await desktop.callTool('desktop_focus_window', args)) as Record<string, unknown>;
      const fenced = wrapUntrustedFileFence(
        `desktop:focus-window:${String(value.id ?? args.windowId ?? 'window')}`,
        JSON.stringify(value, null, 2),
        `desktop-focus-window:${principal.sessionId}`,
      );
      // Window title and process name are untrusted — keep them strictly inside the fence.
      return {
        kind: 'json',
        value: {
          id: value.id ?? args.windowId,
          focused: value.focused === true,
          window: fenced,
        },
      };
    },
  },
];

export interface DesktopMcpServerOptions {
  desktop: DesktopHelperService;
  version: string;
  resolve: (principalId: string) => DesktopMcpPrincipal | null;
  logger: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
  now?: () => number;
}

export class DesktopMcpServerService {
  private readonly legacySessions = new Map<string, LegacyDesktopSessionEntry>();
  private readonly modernHandlers = new Map<string, McpHttpHandler>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly opts: DesktopMcpServerOptions) {
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  async handle(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const principal = request.desktopMcpPrincipal;
    if (!principal) {
      await reply.code(401).send({
        error: { code: 'unauthorized', message: 'A session-scoped Desktop MCP token is required.' },
      });
      return;
    }

    const abort = new AbortController();
    const webRequest = toWebRequest(request, abort.signal);
    const legacy = await isLegacyRequest(webRequest, request.body);

    if (!legacy) {
      const response = await this.modernHandlerFor(principal.id).fetch(webRequest, {
        parsedBody: request.body,
      });
      await sendWebResponse(reply, response, abort);
      return;
    }

    const header = request.headers['mcp-session-id'];
    const sessionId = typeof header === 'string' ? header : undefined;
    if (sessionId !== undefined) {
      const entry = this.legacySessions.get(sessionId);
      if (!entry || entry.principalId !== principal.id) {
        await reply.code(404).send({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found. Re-initialize.' },
          id: null,
        });
        return;
      }
      entry.lastSeen = this.now();
      const response = await entry.transport.handleRequest(webRequest, { parsedBody: request.body });
      await sendWebResponse(reply, response, abort);
      return;
    }

    if (request.method !== 'POST' || !isInitializeRequest(request.body)) {
      await reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'No MCP session. Send initialize first.' },
        id: null,
      });
      return;
    }

    this.enforceSessionCap(principal.id);
    const server = this.buildServer(principal.id, 'legacy');
    let entry: LegacyDesktopSessionEntry | null = null;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        entry = {
          id,
          principalId: principal.id,
          transport,
          server,
          lastSeen: this.now(),
        };
        this.legacySessions.set(id, entry);
      },
    });
    transport.onclose = () => {
      if (entry) this.legacySessions.delete(entry.id);
    };
    await server.connect(transport);
    const response = await transport.handleRequest(webRequest, { parsedBody: request.body });
    await sendWebResponse(reply, response, abort);
  }

  async revoke(principalId: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const entry of [...this.legacySessions.values()]) {
      if (entry.principalId === principalId) closing.push(this.closeLegacy(entry));
    }
    const handler = this.modernHandlers.get(principalId);
    if (handler) {
      this.modernHandlers.delete(principalId);
      closing.push(handler.close());
    }
    await Promise.allSettled(closing);
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweepTimer);
    const closing: Promise<void>[] = [...this.legacySessions.values()].map((entry) => this.closeLegacy(entry));
    for (const handler of this.modernHandlers.values()) closing.push(handler.close());
    this.modernHandlers.clear();
    await Promise.allSettled(closing);
  }

  private modernHandlerFor(principalId: string): McpHttpHandler {
    let handler = this.modernHandlers.get(principalId);
    if (!handler) {
      handler = createMcpHandler(() => this.buildServer(principalId, 'modern'), {
        legacy: 'reject',
        onerror: (err) => this.opts.logger.warn({ err: err.message }, 'desktop mcp modern request failed'),
      });
      this.modernHandlers.set(principalId, handler);
    }
    return handler;
  }

  private enforceSessionCap(principalId: string): void {
    const mine = [...this.legacySessions.values()]
      .filter((e) => e.principalId === principalId)
      .sort((a, b) => a.lastSeen - b.lastSeen);
    while (mine.length >= MAX_SESSIONS_PER_PRINCIPAL) {
      const oldest = mine.shift();
      if (oldest) void this.closeLegacy(oldest);
    }
  }

  private sweep(): void {
    const cutoff = this.now() - IDLE_TTL_MS;
    for (const entry of [...this.legacySessions.values()]) {
      if (entry.lastSeen < cutoff || this.opts.resolve(entry.principalId) === null) void this.closeLegacy(entry);
    }
    for (const principalId of [...this.modernHandlers.keys()]) {
      if (this.opts.resolve(principalId) === null) void this.revoke(principalId);
    }
  }

  private async closeLegacy(entry: LegacyDesktopSessionEntry): Promise<void> {
    this.legacySessions.delete(entry.id);
    try {
      await entry.transport.close();
    } catch {
      /* already closed */
    }
  }

  private buildServer(principalId: string, era: McpProtocolEra): McpServer {
    const server = new McpServer(
      { name: DESKTOP_MCP_SERVER_NAME, version: this.opts.version },
      {
        capabilities: { tools: {} },
        supportedProtocolVersions: [...SUPPORTED_VERSIONS],
        instructions:
          'PocketAgent native desktop control tools for this interactive host session. ' +
          'Prefer UI Automation / Accessibility (desktop_ui_tree / desktop_ui_find / desktop_ui_invoke) over raw pixel clicks. ' +
          'Never ask for or type passwords — password fields and Secure Event Input are refused. ' +
          'If you receive secure_desktop, screen_locked, login_window, target_elevated, permission_denied, or display_asleep, stop and ask a person at the machine.',
      },
    );

    for (const tool of DESKTOP_MCP_TOOLS) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(jsonSchemaOf(tool.input)),
          annotations: {
            title: tool.title,
            readOnlyHint: tool.readOnly,
            destructiveHint: !tool.readOnly,
            openWorldHint: false,
          },
        },
        async (args: Record<string, unknown>) => {
          const started = Date.now();
          const principal = this.opts.resolve(principalId);
          if (!principal) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: 'This Desktop MCP session credential has been revoked.' }],
            };
          }
          try {
            const res = await tool.handler(this.opts.desktop, principal, args);
            // Privacy invariant: NEVER log tool arguments, typed text, UI tree contents, or screenshot bytes.
            this.opts.logger.info(
              { desktopMcpSession: principal.sessionId, tool: tool.name, era, durationMs: Date.now() - started, ok: true },
              'desktop mcp tool call',
            );
            if (res.kind === 'image') {
              return {
                content: [
                  { type: 'text' as const, text: res.text },
                  { type: 'image' as const, data: res.data, mimeType: res.mediaType },
                ],
              };
            }
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(res.value, null, 2) }],
              structuredContent: res.value,
            };
          } catch (err) {
            const payload = formatDesktopErrorForAgent(
              err,
              `desktop-mcp-err:${principal.sessionId}:${tool.name}`,
            );
            this.opts.logger.info(
              {
                desktopMcpSession: principal.sessionId,
                tool: tool.name,
                era,
                durationMs: Date.now() - started,
                ok: false,
                errorCode: payload.code,
              },
              'desktop mcp tool call',
            );
            return {
              isError: true,
              content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          }
        },
      );
    }

    return server;
  }
}

const jsonSchemaCache = new WeakMap<z.ZodRawShape, Record<string, unknown>>();

function jsonSchemaOf(shape: z.ZodRawShape): Record<string, unknown> {
  let schema = jsonSchemaCache.get(shape);
  if (!schema) {
    schema = toJsonSchemaCompat(z.object(shape)) as Record<string, unknown>;
    jsonSchemaCache.set(shape, schema);
  }
  return schema;
}

function toWebRequest(request: FastifyRequest, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, String(value));
  }
  const hasBody = request.method === 'POST' && request.body !== undefined;
  return new Request(`http://pocketagent.invalid${request.url}`, {
    method: request.method,
    headers,
    signal,
    ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
  });
}

async function sendWebResponse(reply: FastifyReply, response: Response, abort: AbortController): Promise<void> {
  reply.hijack();
  const raw = reply.raw;
  const headers: Record<string, string> = { 'x-content-type-options': 'nosniff' };
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  raw.writeHead(response.status, headers);
  if (!response.body) {
    raw.end();
    return;
  }
  const reader = response.body.getReader();
  const onClose = (): void => {
    abort.abort();
    void reader.cancel().catch(() => undefined);
  };
  raw.on('close', onClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      raw.write(value);
    }
  } catch {
    /* client disconnected */
  } finally {
    raw.off('close', onClose);
    raw.end();
  }
}
