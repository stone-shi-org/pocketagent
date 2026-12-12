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
  BROWSER_MCP_SERVER_NAME,
  MCP_MODERN_PROTOCOL_VERSIONS,
  type McpProtocolEra,
} from '@pocketagent/protocol';
import {
  BROWSER_DEFAULT_MAX_TEXT_CHARS,
  BROWSER_DEFAULT_MAX_TREE_DEPTH,
  BROWSER_MAX_TEXT_CHARS,
  BROWSER_MAX_TREE_DEPTH,
  BROWSER_MAX_TYPE_CHARS,
  type BrowserController,
} from '../browser/controller.js';
import { wrapUntrustedFileFence } from '../doc-workspaces/index.js';
import type { BrowserMcpPrincipal } from './browser-attach.js';

/**
 * PA-277: dedicated loopback-only Streamable HTTP MCP server exposing the
 * browser toolset exclusively to opt-in coding-agent sessions holding a
 * session-bound `pab_` ephemeral token.
 *
 * Kept strictly separate from `McpServerService` (`/mcp`) and `MCP_TOOLS`:
 * - Remote MCP clients (`pam_` tokens, Hub `pah_` credentials) never reach
 *   this handler (`app.ts` refuses them at the auth gate with 401 and refuses
 *   non-loopback IPs with 403).
 * - Every tool call is bound to `principal.browserId` — the session's own
 *   project browser — and never accepts a `browserId` argument.
 * - Mutating tools (`browser_navigate`, `browser_click`, `browser_type`)
 *   declare `readOnlyHint: false`; read-only tools declare `readOnlyHint: true`.
 *   In a Claude structured session, tool calls flow through the SDK's
 *   `canUseTool` → `StructuredSession.requestPermission` approval gate.
 * - Nothing here logs tool arguments, typed text, page content, or screenshot
 *   bytes — only tool name, session label, era, duration, and ok/error.
 */

const IDLE_TTL_MS = 30 * 60_000;
const MAX_SESSIONS_PER_PRINCIPAL = 4;
const SWEEP_INTERVAL_MS = 60_000;

const SUPPORTED_VERSIONS: readonly string[] = [
  ...MCP_MODERN_PROTOCOL_VERSIONS,
  ...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => !MCP_MODERN_PROTOCOL_VERSIONS.includes(v)),
];

interface LegacyBrowserSessionEntry {
  id: string;
  principalId: string;
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
}

interface BrowserMcpToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  readOnly: boolean;
  handler: (
    controller: BrowserController,
    principal: BrowserMcpPrincipal,
    args: Record<string, unknown>,
  ) => Promise<BrowserMcpToolResponse>;
}

type BrowserMcpToolResponse =
  | { kind: 'json'; value: Record<string, unknown> }
  | { kind: 'image'; text: string; mediaType: 'image/jpeg'; data: string };

const BROWSER_MCP_TOOLS: readonly BrowserMcpToolDef[] = [
  {
    name: 'browser_list_tabs',
    title: 'List browser tabs',
    description:
      "List open tabs in this project's shared Chromium browser (id, url, title, active). " +
      'Starts the shared browser on first use.',
    input: {},
    readOnly: true,
    async handler(controller, principal) {
      const value = await controller.listTabs(principal.browserId);
      return { kind: 'json', value: value as unknown as Record<string, unknown> };
    },
  },
  {
    name: 'browser_switch_tab',
    title: 'Switch active browser tab',
    description: 'Switch the active tab used by browser tools to a tabId returned by browser_list_tabs.',
    input: {
      tabId: z.string().min(1).max(200).describe('Tab id from browser_list_tabs.'),
    },
    readOnly: true,
    async handler(controller, principal, args) {
      const value = await controller.switchTab(principal.browserId, String(args.tabId ?? ''));
      return { kind: 'json', value: value as unknown as Record<string, unknown> };
    },
  },
  {
    name: 'browser_snapshot',
    title: 'Snapshot page accessibility tree and text',
    description:
      'Read the active tab as a structured accessibility tree with short element refs (e1, e2, …) and capped ' +
      'visible text. Prefer this over browser_screenshot. Password values are redacted; ask the user to sign in ' +
      'via the PocketAgent live browser view for logins, MFA, or CAPTCHAs. Refs are invalidated on navigation.',
    input: {
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(BROWSER_MAX_TREE_DEPTH)
        .optional()
        .describe(`Maximum tree depth (default ${BROWSER_DEFAULT_MAX_TREE_DEPTH}, max ${BROWSER_MAX_TREE_DEPTH}).`),
      maxTextChars: z
        .number()
        .int()
        .min(200)
        .max(BROWSER_MAX_TEXT_CHARS)
        .optional()
        .describe(`Maximum visible page text chars (default ${BROWSER_DEFAULT_MAX_TEXT_CHARS}, max ${BROWSER_MAX_TEXT_CHARS}).`),
    },
    readOnly: true,
    async handler(controller, principal, args) {
      const snap = await controller.snapshot(principal.browserId, {
        ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
        ...(typeof args.maxTextChars === 'number' ? { maxTextChars: args.maxTextChars } : {}),
      });
      const fenced = wrapUntrustedFileFence(
        `browser:${snap.url || 'about:blank'}`,
        `Title: ${snap.title}\n\nAccessibility tree:\n${snap.tree || '(no interactive elements)'}\n\nVisible text:\n${snap.text || '(empty)'}`,
        `browser-mcp-snapshot:${principal.browserId}:${snap.tabId}:${snap.url}`,
      );
      return {
        kind: 'json',
        value: {
          tabId: snap.tabId,
          url: snap.url,
          elementCount: snap.elementCount,
          truncated: snap.truncated,
          snapshot: fenced,
        },
      };
    },
  },
  {
    name: 'browser_screenshot',
    title: 'Capture browser screenshot',
    description:
      'Capture a size-capped JPEG screenshot of the active tab (max 1280×1280). ' +
      'Prefer browser_snapshot first to inspect structure and text.',
    input: {
      fullPage: z
        .boolean()
        .optional()
        .describe('Capture up to the capped page height (1280px max) instead of viewport only (default false).'),
    },
    readOnly: true,
    async handler(controller, principal, args) {
      const shot = await controller.screenshot(principal.browserId, {
        fullPage: args.fullPage === true,
      });
      return {
        kind: 'image',
        text: `Screenshot of ${shot.url || 'about:blank'} (tab ${shot.tabId}, ${shot.width}×${shot.height}, ${Math.max(1, Math.round(shot.bytes / 1024))} KB).`,
        mediaType: shot.mediaType,
        data: shot.data,
      };
    },
  },
  {
    name: 'browser_navigate',
    title: 'Navigate browser to URL',
    description:
      'Navigate the active tab (or open a new tab) to an http(s) URL in the shared browser. ' +
      'Invalidates previous element refs; call browser_snapshot afterward.',
    input: {
      url: z.string().min(1).max(8_192).describe('The http:// or https:// URL to open.'),
      newTab: z.boolean().optional().describe('Open the URL in a new tab and switch to it (default false).'),
    },
    readOnly: false,
    async handler(controller, principal, args) {
      const value = await controller.navigate(principal.browserId, String(args.url ?? ''), {
        newTab: args.newTab === true,
      });
      return { kind: 'json', value: value as unknown as Record<string, unknown> };
    },
  },
  {
    name: 'browser_click',
    title: 'Click element by ref',
    description:
      'Click an element by its short ref (e.g. "e3") from the most recent browser_snapshot. ' +
      'Fails if the page navigated since the snapshot.',
    input: {
      ref: z.string().min(1).max(16).describe('Element ref from browser_snapshot (e.g. "e1").'),
    },
    readOnly: false,
    async handler(controller, principal, args) {
      const value = await controller.click(principal.browserId, String(args.ref ?? ''));
      return { kind: 'json', value: value as unknown as Record<string, unknown> };
    },
  },
  {
    name: 'browser_type',
    title: 'Type text into element by ref',
    description:
      `Type text (max ${BROWSER_MAX_TYPE_CHARS} chars) into an editable element by its ref from browser_snapshot. ` +
      'Refuses password fields — ask the user to sign in via the live browser view instead.',
    input: {
      ref: z.string().min(1).max(16).describe('Element ref from browser_snapshot (e.g. "e1").'),
      text: z.string().max(BROWSER_MAX_TYPE_CHARS).describe(`Text to type (max ${BROWSER_MAX_TYPE_CHARS} chars).`),
      clear: z.boolean().optional().describe('Clear existing text before typing (default false).'),
      submit: z.boolean().optional().describe('Press Enter after typing to submit the form (default false).'),
    },
    readOnly: false,
    async handler(controller, principal, args) {
      const value = await controller.type(
        principal.browserId,
        String(args.ref ?? ''),
        typeof args.text === 'string' ? args.text : String(args.text ?? ''),
        { clear: args.clear === true, submit: args.submit === true },
      );
      return { kind: 'json', value: value as unknown as Record<string, unknown> };
    },
  },
];

export interface BrowserMcpServerOptions {
  controller: BrowserController;
  version: string;
  resolve: (principalId: string) => BrowserMcpPrincipal | null;
  logger: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
  now?: () => number;
}

export class BrowserMcpServerService {
  private readonly legacySessions = new Map<string, LegacyBrowserSessionEntry>();
  private readonly modernHandlers = new Map<string, McpHttpHandler>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly opts: BrowserMcpServerOptions) {
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  async handle(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const principal = request.browserMcpPrincipal;
    if (!principal) {
      await reply.code(401).send({
        error: { code: 'unauthorized', message: 'A session-scoped Browser MCP token is required.' },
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
    let entry: LegacyBrowserSessionEntry | null = null;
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
        onerror: (err) => this.opts.logger.warn({ err: err.message }, 'browser mcp modern request failed'),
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

  private async closeLegacy(entry: LegacyBrowserSessionEntry): Promise<void> {
    this.legacySessions.delete(entry.id);
    try {
      await entry.transport.close();
    } catch {
      /* already closed */
    }
  }

  private buildServer(principalId: string, era: McpProtocolEra): McpServer {
    const server = new McpServer(
      { name: BROWSER_MCP_SERVER_NAME, version: this.opts.version },
      {
        capabilities: { tools: {} },
        supportedProtocolVersions: [...SUPPORTED_VERSIONS],
        instructions:
          "PocketAgent shared browser tools for this project's persistent Chromium. " +
          'Prefer browser_snapshot (accessibility tree + text + refs e1, e2, …) over browser_screenshot. ' +
          'Never ask for or type passwords — tell the user to sign in using the live browser view.',
      },
    );

    for (const tool of BROWSER_MCP_TOOLS) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(jsonSchemaOf(tool.input)),
          annotations: {
            title: tool.title,
            readOnlyHint: tool.readOnly,
            destructiveHint: false,
            openWorldHint: true,
          },
        },
        async (args: Record<string, unknown>) => {
          const started = Date.now();
          const principal = this.opts.resolve(principalId);
          if (!principal) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: 'This Browser MCP session credential has been revoked.' }],
            };
          }
          try {
            const res = await tool.handler(this.opts.controller, principal, args);
            // Privacy invariant: never log tool arguments, typed text, page content, or screenshot bytes.
            this.opts.logger.info(
              { browserMcpSession: principal.sessionId, tool: tool.name, era, durationMs: Date.now() - started, ok: true },
              'browser mcp tool call',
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
            const message = err instanceof Error ? err.message : String(err);
            this.opts.logger.info(
              { browserMcpSession: principal.sessionId, tool: tool.name, era, durationMs: Date.now() - started, ok: false },
              'browser mcp tool call',
            );
            return { isError: true, content: [{ type: 'text' as const, text: message }] };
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
