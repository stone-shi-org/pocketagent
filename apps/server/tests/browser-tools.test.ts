import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  BROWSER_MCP_SERVER_NAME,
  BROWSER_MCP_SERVER_PATH,
  BROWSER_MCP_TOOL_NAMES,
  BROWSER_MUTATING_TOOL_NAMES,
  BROWSER_PROTOCOL_VERSION,
  BROWSER_READ_ONLY_TOOL_NAMES,
  DESKTOP_MCP_SERVER_PATH,
  type BrowserServerMessage,
  type SessionInfo,
} from '@pocketagent/protocol';
import { findChromiumExecutable } from '../src/browser/chromium.js';
import {
  BROWSER_MAX_SCREENSHOT_HEIGHT,
  BROWSER_MAX_SCREENSHOT_WIDTH,
  BROWSER_MAX_TEXT_CHARS,
  BROWSER_MAX_TREE_DEPTH,
  BROWSER_MAX_TYPE_CHARS,
  BrowserController,
  BrowserToolError,
  clampScreenshotDimensions,
  clampSnapshotLimits,
  validateBrowserNavigableUrl,
} from '../src/browser/controller.js';
import { BrowserService } from '../src/browser/service.js';
import {
  hasProxyForwardingHeader,
  isDirectLoopbackRequest,
  isLoopbackAddress,
} from '../src/mcp-server/loopback.js';
import { MCP_TOOLS } from '../src/mcp-server/tools.js';
import { PLANNER_TOOLS } from '../src/planner/tools.js';
import {
  PlannerWorkspaceRegistry,
  type PlannerWorkspaceRow,
  type PlannerWorkspaceStore,
} from '../src/planner/workspaces.js';
import { WorkspaceRegistry } from '../src/workspaces/index.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';
import { startFakeChromium, type FakeChromium } from './helpers-browser.js';

/**
 * PA-277: first-class browser toolset over the shared PA-178 Chromium.
 *
 * Covers:
 * - Pure unit tests: URL validation, ref assignment & invalidation on
 *   navigation, password refusal, size caps, viewer `agent-control` indicator,
 *   no secret/screenshot logging.
 * - Pocket Agent approval gating (read-only exempt; mutating paused for approval).
 * - Coding-agent Browser MCP server (`/mcp/browser`, `pab_` loopback-only
 *   ephemeral token, opt-in `attachBrowserMcp`, disclosure `browserMcpAttached`,
 *   isolation from `/mcp` and `MCP_TOOLS`).
 * - Real-Chromium end-to-end tests against a local HTTP test page (skipped
 *   when no Chromium is installed, matching `browser-service.test.ts`).
 */

const seenSdkOptions: Record<string, unknown>[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    seenSdkOptions.push(options);
    const signal = (options.abortController as AbortController | undefined)?.signal;
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sess_browser_mcp' };
        if (signal) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      },
      interrupt: async () => {},
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

const { StructuredSession } = await import('../src/sessions/structured-session.js');

function memoryPlannerStore(rows: PlannerWorkspaceRow[]): PlannerWorkspaceStore {
  return {
    list: () => rows,
    insert: (row) => void rows.push(row),
    delete: () => false,
    rename: () => undefined,
    setDefaultModelId: () => undefined,
    setPath: () => undefined,
    setMemoryEnabled: () => undefined,
    setMcpEnabled: () => undefined,
    setIdentityPrompt: () => undefined,
    setLiveProvider: () => undefined,
    setStarterPrompts: () => undefined,
    setLastConsolidatedAt: () => undefined,
    isSeeded: () => true,
    markSeeded: () => undefined,
  } as unknown as PlannerWorkspaceStore;
}

type LlmBody = {
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const reply = (content: string) => sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);
const callTool = (name: string, args: unknown, id = 'call_1') =>
  sse([
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]);

function scripted(responses: Array<() => Response>) {
  const bodies: LlmBody[] = [];
  const fetchImpl = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as LlmBody);
    return responses[Math.min(bodies.length - 1, responses.length - 1)]!();
  });
  return { fetchImpl, bodies };
}

function parseEvents(payload: string): Array<{ kind: string; [key: string]: unknown }> {
  return payload
    .split('\n\n')
    .map((c) => c.trim())
    .filter((c) => c.startsWith('data:'))
    .map((c) => JSON.parse(c.replace(/^data: /, '')));
}

async function mcpJsonRpc(
  app: TestApp['app'],
  url: string,
  token: string | null,
  body: Record<string, unknown>,
  sessionId?: string,
  extraHeaders?: Record<string, string>,
  remoteAddress?: string,
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    ...extraHeaders,
  };
  return app.inject({
    method: 'POST',
    url,
    headers,
    payload: body,
    ...(remoteAddress ? { remoteAddress } : {}),
  });
}

function parseMcpBody(res: { headers: Record<string, unknown>; payload: string }): Record<string, unknown> {
  const ct = String(res.headers['content-type'] ?? '');
  if (ct.includes('text/event-stream')) {
    const dataLine = res.payload
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('data:'))
      .at(-1);
    return JSON.parse((dataLine ?? 'data: {}').replace(/^data:\s*/, '')) as Record<string, unknown>;
  }
  return JSON.parse(res.payload) as Record<string, unknown>;
}

describe('BrowserController pure unit tests (PA-277)', () => {
  let fake: FakeChromium;
  let service: BrowserService;
  let controller: BrowserController;
  let workspaceRoot: string;

  async function setup(controllerOpts?: ConstructorParameters<typeof BrowserController>[1]) {
    fake = await startFakeChromium();
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa277-ws-'));
    const rows: PlannerWorkspaceRow[] = [
      { id: 'agent-1', name: 'Helper', path: workspaceRoot, isDefault: true, createdAt: 0 } as PlannerWorkspaceRow,
    ];
    service = new BrowserService({
      dataDir: fake.dataDir,
      workspaces: new WorkspaceRegistry([workspaceRoot]),
      plannerWorkspaces: new PlannerWorkspaceRegistry(memoryPlannerStore(rows)),
      ...fake.options,
    });
    controller = new BrowserController(service, { settleMs: 0, controlCooldownMs: 25, ...controllerOpts });
  }

  afterEach(async () => {
    controller?.clearAll();
    await service?.shutdown();
    await fake?.close();
    if (workspaceRoot) fs.rmSync(workspaceRoot, { recursive: true, force: true });
    workspaceRoot = '';
  });

  it('validates URLs to http(s) only and enforces length caps', () => {
    expect(validateBrowserNavigableUrl('http://127.0.0.1:8080/form')).toBe('http://127.0.0.1:8080/form');
    expect(validateBrowserNavigableUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    for (const bad of [
      '',
      '   ',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'chrome://settings',
      'about:blank',
      'ftp://example.com/a',
      'not a url',
      `https://example.com/${'a'.repeat(9000)}`,
    ]) {
      expect(() => validateBrowserNavigableUrl(bad), bad).toThrow(BrowserToolError);
    }
  });

  it('clamps snapshot depth, text length, and screenshot dimensions', () => {
    expect(clampSnapshotLimits({ maxDepth: 999, maxTextChars: 999_999 })).toEqual({
      maxDepth: BROWSER_MAX_TREE_DEPTH,
      maxTextChars: BROWSER_MAX_TEXT_CHARS,
    });
    expect(clampSnapshotLimits({ maxDepth: -3, maxTextChars: 10 })).toEqual({
      maxDepth: 1,
      maxTextChars: 200,
    });
    expect(clampScreenshotDimensions(4000, 3000)).toEqual({
      width: BROWSER_MAX_SCREENSHOT_WIDTH,
      height: BROWSER_MAX_SCREENSHOT_HEIGHT,
    });
  });

  it('requires a snapshot first, invalidates refs on navigation, and rejects stale or unknown refs', async () => {
    await setup();
    await expect(controller.click('pocket-agent-1', 'e1')).rejects.toMatchObject({
      code: 'no_snapshot',
      message: expect.stringContaining('browser_snapshot'),
    });

    fake.setEvaluateHandler((expr) => {
      if (expr.includes('__pa_browser_refs_v1') && expr.includes('LANDMARK_TAGS')) {
        return {
          url: 'https://example.test/form',
          title: 'Form',
          tree: '- textbox "Name" [ref=e1]\n- button "Submit" [ref=e2]',
          text: 'Name Submit',
          refs: [
            { ref: 'e1', role: 'textbox', name: 'Name', tag: 'input', inputType: 'text', isPassword: false },
            { ref: 'e2', role: 'button', name: 'Submit', tag: 'button', isPassword: false },
          ],
          truncated: false,
        };
      }
      if (expr.includes('getBoundingClientRect')) return { status: 'ok', x: 50, y: 20 };
      if (expr.includes('readyState')) return { url: 'https://example.test/form', title: 'Form', readyState: 'complete' };
      return undefined;
    });

    const snap = await controller.snapshot('pocket-agent-1');
    expect(snap.refs.map((r) => r.ref)).toEqual(['e1', 'e2']);
    // Never enables Runtime domain.
    expect(fake.commands.some((c) => c.method === 'Runtime.enable')).toBe(false);

    // Unknown ref
    await expect(controller.click('pocket-agent-1', 'e99')).rejects.toMatchObject({
      code: 'unknown_ref',
      message: expect.stringContaining('browser_snapshot'),
    });

    // Valid click dispatches real CDP mouse events
    const clicked = await controller.click('pocket-agent-1', 'e2');
    expect(clicked.clicked).toBe('e2');
    expect(fake.commands.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type)).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);

    // Navigation invalidates refs immediately
    fake.navigateTarget('T1', 'https://example.test/other');
    await expect(controller.click('pocket-agent-1', 'e2')).rejects.toMatchObject({
      code: 'stale_refs',
      message: expect.stringContaining('invalidated by page navigation'),
    });
    await expect(controller.type('pocket-agent-1', 'e1', 'hello')).rejects.toMatchObject({
      code: 'stale_refs',
      message: expect.stringContaining('browser_snapshot'),
    });
  });

  it('refuses typing into password fields (both snapshot metadata and live DOM check) and never sends Input.insertText', async () => {
    await setup();
    fake.setEvaluateHandler((expr) => {
      if (expr.includes('LANDMARK_TAGS')) {
        return {
          url: 'https://example.test/login',
          title: 'Sign in',
          tree:
            '- textbox "Email" [ref=e1]\n' +
            '- textbox "Password" [ref=e2] [password - use request_browser_help]\n' +
            '- textbox "Dynamic" [ref=e3]',
          text: 'Sign in',
          refs: [
            { ref: 'e1', role: 'textbox', name: 'Email', tag: 'input', inputType: 'email', isPassword: false },
            { ref: 'e2', role: 'textbox', name: 'Password', tag: 'input', inputType: 'password', isPassword: true },
            // Pretend e3 turned into a password input after snapshot
            { ref: 'e3', role: 'textbox', name: 'Dynamic', tag: 'input', inputType: 'text', isPassword: false },
          ],
          truncated: false,
        };
      }
      if (expr.includes('isPasswordEl')) {
        return { status: 'password' };
      }
      return undefined;
    });

    await controller.snapshot('pocket-agent-1');
    const commandsBefore = fake.commands.length;

    // 1. Caught from snapshot metadata before even touching CDP
    await expect(controller.type('pocket-agent-1', 'e2', 'super-secret')).rejects.toMatchObject({
      code: 'password_field',
      message: expect.stringContaining('request_browser_help'),
    });
    expect(fake.commands.length).toBe(commandsBefore);

    // 2. Caught by live DOM check even when snapshot metadata said non-password
    await expect(controller.type('pocket-agent-1', 'e3', 'super-secret')).rejects.toMatchObject({
      code: 'password_field',
      message: expect.stringContaining('request_browser_help'),
    });
    expect(fake.commands.some((c) => c.method === 'Input.insertText')).toBe(false);
  });

  it('enforces size caps on typed text, snapshot text, and screenshot bytes', async () => {
    await setup({ maxScreenshotBytes: 50 });
    fake.setEvaluateHandler((expr) => {
      if (expr.includes('LANDMARK_TAGS')) {
        return {
          url: 'https://example.test/big',
          title: 'Big',
          tree: '- textbox "Note" [ref=e1]',
          text: 'x'.repeat(5000),
          refs: [{ ref: 'e1', role: 'textbox', name: 'Note', tag: 'textarea', isPassword: false }],
          truncated: false,
        };
      }
      if (expr.includes('scrollWidth')) {
        return { width: 2560, height: 1440, scrollWidth: 2560, scrollHeight: 5000, url: 'https://example.test/big', title: 'Big' };
      }
      return undefined;
    });

    const snap = await controller.snapshot('pocket-agent-1', { maxTextChars: 300 });
    expect(snap.text.length).toBe(300);
    expect(snap.truncated).toBe(true);

    await expect(controller.type('pocket-agent-1', 'e1', 'a'.repeat(BROWSER_MAX_TYPE_CHARS + 1))).rejects.toMatchObject({
      code: 'size_limit',
    });

    // Oversized screenshot (> maxScreenshotBytes=50) retries at quality 45 then refuses cleanly
    fake.setScreenshotData(Buffer.alloc(200, 0x42).toString('base64'));
    await expect(controller.screenshot('pocket-agent-1')).rejects.toMatchObject({ code: 'size_limit' });
    const shotCmds = fake.commands.filter((c) => c.method === 'Page.captureScreenshot');
    expect(shotCmds).toHaveLength(2);
    expect(shotCmds[0]!.params).toMatchObject({
      format: 'jpeg',
      quality: 75,
      clip: { x: 0, y: 0, width: BROWSER_MAX_SCREENSHOT_WIDTH, height: BROWSER_MAX_SCREENSHOT_HEIGHT, scale: 1 },
    });
    expect(shotCmds[1]!.params).toMatchObject({ quality: 45 });
  });

  it('lists and switches tabs and refuses unknown tab ids', async () => {
    await setup();
    await controller.navigate('pocket-agent-1', 'https://example.test/one');
    const second = await controller.navigate('pocket-agent-1', 'https://example.test/two', { newTab: true });
    const listed = await controller.listTabs('pocket-agent-1');
    expect(listed.activeTabId).toBe(second.tabId);
    expect(listed.tabs.length).toBeGreaterThanOrEqual(2);
    const firstTab = listed.tabs.find((tab) => tab.id !== second.tabId)!;
    const switched = await controller.switchTab('pocket-agent-1', firstTab.id);
    expect(switched.activeTabId).toBe(firstTab.id);
    await expect(controller.switchTab('pocket-agent-1', 'nonexistent')).rejects.toMatchObject({
      code: 'tab_not_found',
    });
  });
});

describe('Planner approval gating, viewer indicator, and Browser MCP server (PA-277)', () => {
  let t: TestApp;
  let fake: FakeChromium;
  let logs: string;

  afterEach(async () => {
    await t?.cleanup();
    await fake?.close();
    seenSdkOptions.length = 0;
  });

  async function setupApp(opts: {
    fetchImpl?: ReturnType<typeof vi.fn>;
    withBrowser?: boolean;
  } = {}) {
    fake = await startFakeChromium();
    logs = '';
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    t = await createTestApp(
      { LOG_LEVEL: 'debug' },
      undefined,
      undefined,
      undefined,
      opts.fetchImpl as unknown as typeof fetch | undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      opts.withBrowser === false ? { browserOptions: { findExecutable: () => null } } : { browserOptions: fake.options },
    );
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://llm.example.com' },
    });
  }

  it('keeps network /mcp catalog free of browser tools and omits browser tools from planner when Chromium is absent', async () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.name).not.toMatch(/browser/i);
    }

    const llm = scripted([() => reply('hi')]);
    await setupApp({ fetchImpl: llm.fetchImpl, withBrowser: false });
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json() as { id: string };
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'hello' },
    });
    const offered = llm.bodies[0]!.tools!.map((x) => x.function.name);
    for (const name of BROWSER_MCP_TOOL_NAMES) {
      expect(offered).not.toContain(name);
    }
    for (const name of BROWSER_READ_ONLY_TOOL_NAMES) {
      expect(PLANNER_TOOLS.find((x) => x.name === name)?.readOnly).toBe(true);
    }
    for (const name of BROWSER_MUTATING_TOOL_NAMES) {
      expect(PLANNER_TOOLS.find((x) => x.name === name)?.readOnly).toBe(false);
    }
  });

  it('exempts read-only browser tools from approval and pauses mutating browser tools for approval', async () => {
    const llm = scripted([
      () => callTool('browser_list_tabs', {}, 'c_list'),
      () => callTool('browser_screenshot', {}, 'c_shot'),
      () => callTool('browser_navigate', { url: 'https://example.test/dashboard' }, 'c_nav'),
      () => reply('Navigated after approval.'),
    ]);
    await setupApp({ fetchImpl: llm.fetchImpl });
    fake.setEvaluateHandler((expr) => {
      if (expr.includes('scrollWidth')) {
        return { width: 800, height: 600, scrollWidth: 800, scrollHeight: 600, url: 'about:blank', title: '' };
      }
      if (expr.includes('readyState')) {
        return { url: 'https://example.test/dashboard', title: 'Dash', readyState: 'complete' };
      }
      return undefined;
    });

    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json() as { id: string };

    const firstLeg = parseEvents(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/planner/chats/${chat.id}/messages`,
          headers: authHeaders(t.cookie),
          payload: { content: 'open dashboard' },
        })
      ).payload,
    );

    // Read-only list_tabs + screenshot ran without approval; browser_navigate paused!
    const listResult = firstLeg.find((e) => e.kind === 'tool_result' && e.toolUseId === 'c_list');
    const shotResult = firstLeg.find((e) => e.kind === 'tool_result' && e.toolUseId === 'c_shot');
    expect(listResult).toMatchObject({ isError: false });
    expect(shotResult).toMatchObject({
      isError: false,
      image: { mediaType: 'image/jpeg', data: expect.any(String) },
    });
    const approval = firstLeg.find((e) => e.kind === 'permission_request');
    expect(approval).toMatchObject({ toolName: 'browser_navigate' });
    expect(fake.commands.some((c) => c.method === 'Page.navigate')).toBe(false);

    // Approve browser_navigate -> executes and finishes turn
    const secondLeg = parseEvents(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/planner/chats/${chat.id}/approvals/${approval!.id}`,
          headers: authHeaders(t.cookie),
          payload: { decision: 'allow_once' },
        })
      ).payload,
    );
    expect(fake.commands.some((c) => c.method === 'Page.navigate' && c.params.url === 'https://example.test/dashboard')).toBe(true);
    expect(secondLeg.at(-1)).toMatchObject({ kind: 'turn_complete' });
    // Screenshot JPEG bytes must never reach logs
    expect(logs).not.toContain('/9j/');
  });

  it('emits agent-control true/false to connected live viewers while a browser tool acts', async () => {
    await setupApp();
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (t.app.server.address() as AddressInfo).port;
    const workspaces = (
      await t.app.inject({ method: 'GET', url: '/api/planner/workspaces', headers: authHeaders(t.cookie) })
    ).json().workspaces as { id: string }[];
    const browserId = `pocket-${workspaces[0]!.id}`;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/${browserId}/ws?v=${BROWSER_PROTOCOL_VERSION}`, {
      headers: { cookie: t.cookie },
    });
    const messages: BrowserServerMessage[] = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as BrowserServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitFor(() => messages.some((m) => m.type === 'tabs'));

    const fastController = new BrowserController(t.context.browsers, { controlCooldownMs: 30, settleMs: 0 });
    await fastController.listTabs(browserId);

    await waitFor(() => messages.some((m) => m.type === 'agent-control' && m.active === true));
    expect(messages.find((m) => m.type === 'agent-control' && m.active === true)).toEqual({
      type: 'agent-control',
      active: true,
      tool: 'browser_list_tabs',
    });
    await waitFor(() => messages.some((m) => m.type === 'agent-control' && m.active === false));
    ws.close();
  });

  it('attaches Browser MCP in memory to opt-in structured Claude sessions, discloses it, enforces principal isolation, and revokes on exit', async () => {
    await setupApp();

    // StructuredSession attaches pocketagent-browser in mcpServers only, never in env
    const direct = new StructuredSession({
      id: 's-direct',
      title: 'T',
      agent: 'claude',
      agentDisplayName: 'Claude Code',
      cwd: t.projectDir,
      env: { HOME: '/tmp' },
      workspaceLabel: 'proj',
      eventBufferBytes: 64 * 1024,
      createdAt: Date.now(),
      browserMcp: { url: 'http://127.0.0.1:8787/mcp/browser', token: 'pab_testtoken' },
    });
    await direct.start();
    expect(seenSdkOptions.at(-1)!.mcpServers).toEqual({
      [BROWSER_MCP_SERVER_NAME]: {
        type: 'http',
        url: 'http://127.0.0.1:8787/mcp/browser',
        headers: { Authorization: 'Bearer pab_testtoken' },
      },
    });
    expect(JSON.stringify(seenSdkOptions.at(-1)!.env)).not.toContain('pab_testtoken');
    expect(direct.browserMcpAttached).toBe(true);
    direct.terminate();

    // Terminal transport is refused with 400
    const badTransport = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, cols: 80, rows: 24, transport: 'terminal', attachBrowserMcp: true },
    });
    expect(badTransport.statusCode).toBe(400);

    // Default (omitted) attaches nothing
    const offRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, cols: 80, rows: 24, transport: 'structured' },
    });
    expect(offRes.statusCode).toBe(201);
    const offInfo = offRes.json() as SessionInfo;
    expect(offInfo.browserMcpAttached).toBe(false);
    expect(t.context.browserMcpAttach.activeCount()).toBe(0);

    // Opt-in structured Claude session attaches Browser MCP and discloses it
    const onRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, cols: 80, rows: 24, transport: 'structured', attachBrowserMcp: true },
    });
    expect(onRes.statusCode).toBe(201);
    const onInfo = onRes.json() as SessionInfo;
    expect(onInfo.browserMcpAttached).toBe(true);
    expect(t.context.browserMcpAttach.activeCount()).toBe(1);

    const sdkOpts = seenSdkOptions.at(-1)!;
    const mcpServers = sdkOpts.mcpServers as Record<string, { url: string; headers: { Authorization: string } }>;
    const entry = mcpServers[BROWSER_MCP_SERVER_NAME]!;
    expect(entry.url).toContain(BROWSER_MCP_SERVER_PATH);
    const pabToken = entry.headers.Authorization.replace(/^Bearer /, '');
    expect(pabToken.startsWith('pab_')).toBe(true);
    expect(JSON.stringify(sdkOpts.env)).not.toContain(pabToken);

    // Mint an external pam_ MCP token and verify strict principal separation
    const pamToken = (
      await t.app.inject({
        method: 'POST',
        url: '/api/mcp/tokens',
        headers: authHeaders(t.cookie),
        payload: { label: 'ext', scopes: ['read', 'sessions', 'planner', 'admin'] },
      })
    ).json().token as string;

    // /mcp/browser refuses no-auth, cookie, pam_ token, and non-loopback IP
    expect((await mcpJsonRpc(t.app, BROWSER_MCP_SERVER_PATH, null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).statusCode).toBe(401);
    expect((await mcpJsonRpc(t.app, BROWSER_MCP_SERVER_PATH, pamToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).statusCode).toBe(401);
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: BROWSER_MCP_SERVER_PATH,
          headers: { cookie: t.cookie, 'content-type': 'application/json' },
          payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await mcpJsonRpc(
          t.app,
          BROWSER_MCP_SERVER_PATH,
          pabToken,
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          undefined,
          undefined,
          '203.0.113.10',
        )
      ).statusCode,
    ).toBe(403);

    // pab_ token is refused on /mcp and REST routes
    expect((await mcpJsonRpc(t.app, '/mcp', pabToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: '/api/browsers', headers: { authorization: `Bearer ${pabToken}` } })).statusCode).toBe(401);

    // Valid loopback pab_ session: initialize -> tools/list -> tools/call
    const initRes = await mcpJsonRpc(t.app, BROWSER_MCP_SERVER_PATH, pabToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(initRes.statusCode).toBe(200);
    const mcpSessionId = String(initRes.headers['mcp-session-id']);
    expect(mcpSessionId.length).toBeGreaterThan(0);

    const listRes = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      mcpSessionId,
    );
    const listBody = parseMcpBody(listRes) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    };
    const listedNames = listBody.result.tools.map((tool) => tool.name);
    expect(listedNames).toEqual([...BROWSER_MCP_TOOL_NAMES]);
    for (const tool of listBody.result.tools) {
      const expectedReadOnly = (BROWSER_READ_ONLY_TOOL_NAMES as readonly string[]).includes(tool.name);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(expectedReadOnly);
    }

    // Call browser_list_tabs via MCP
    const tabsCall = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } },
      mcpSessionId,
    );
    const tabsBody = parseMcpBody(tabsCall) as { result: { isError?: boolean; structuredContent?: { activeTabId: string } } };
    expect(tabsBody.result.isError).not.toBe(true);
    expect(tabsBody.result.structuredContent?.activeTabId).toBe('T1');

    // Call browser_screenshot via MCP -> returns native MCP image content block
    const shotCall = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } },
      mcpSessionId,
    );
    const shotBody = parseMcpBody(shotCall) as {
      result: { content: Array<{ type: string; mimeType?: string; data?: string }> };
    };
    expect(shotBody.result.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg' && Boolean(c.data))).toBe(true);

    // Revoking the session immediately revokes the pab_ token
    await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${onInfo.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(t.context.browserMcpAttach.activeCount()).toBe(0);
    const afterRevoke = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_list_tabs', arguments: {} } },
      mcpSessionId,
    );
    expect(afterRevoke.statusCode).toBe(401);
  });

  it('refuses attachBrowserMcp with 409 when no Chromium is available on the host', async () => {
    await setupApp({ withBrowser: false });
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, cols: 80, rows: 24, transport: 'structured', attachBrowserMcp: true },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'browser_mcp_unavailable' } });
  });

  it('enforces direct-loopback gate on /mcp/browser and /mcp/desktop even when POCKETAGENT_TRUST_PROXY=true', async () => {
    fake = await startFakeChromium();
    t = await createTestApp(
      { POCKETAGENT_TRUST_PROXY: 'true' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { browserOptions: fake.options },
    );

    const browserId = t.context.browsers.scopeForCwd(t.projectDir)!;
    const { token: pabToken } = t.context.browserMcpAttach.issue('sess-proxy-test', browserId, 'TestProject');
    const initPayload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    };

    // 1. Forged X-Forwarded-For: 127.0.0.1 from a non-loopback TCP peer must be refused (403)
    const forgedBrowser = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      initPayload,
      undefined,
      { 'x-forwarded-for': '127.0.0.1' },
      '203.0.113.10',
    );
    expect(forgedBrowser.statusCode).toBe(403);

    const forgedDesktop = await mcpJsonRpc(
      t.app,
      DESKTOP_MCP_SERVER_PATH,
      null,
      initPayload,
      undefined,
      { 'x-forwarded-for': '127.0.0.1' },
      '203.0.113.10',
    );
    expect(forgedDesktop.statusCode).toBe(403);

    // 2. Non-loopback TCP peer with no forwarding header must be refused (403)
    expect(
      (await mcpJsonRpc(t.app, BROWSER_MCP_SERVER_PATH, pabToken, initPayload, undefined, undefined, '203.0.113.10'))
        .statusCode,
    ).toBe(403);
    expect(
      (await mcpJsonRpc(t.app, DESKTOP_MCP_SERVER_PATH, null, initPayload, undefined, undefined, '203.0.113.10'))
        .statusCode,
    ).toBe(403);

    // 3. Loopback TCP peer carrying ANY proxy forwarding header must be refused (403)
    for (const [headerName, headerValue] of [
      ['x-forwarded-for', '127.0.0.1'],
      ['x-forwarded-host', 'localhost:8787'],
      ['x-real-ip', '127.0.0.1'],
      ['forwarded', 'for=127.0.0.1'],
    ] as const) {
      const browserProxied = await mcpJsonRpc(
        t.app,
        BROWSER_MCP_SERVER_PATH,
        pabToken,
        initPayload,
        undefined,
        { [headerName]: headerValue },
        '127.0.0.1',
      );
      expect(browserProxied.statusCode, `/mcp/browser with ${headerName}`).toBe(403);

      const desktopProxied = await mcpJsonRpc(
        t.app,
        DESKTOP_MCP_SERVER_PATH,
        null,
        initPayload,
        undefined,
        { [headerName]: headerValue },
        '127.0.0.1',
      );
      expect(desktopProxied.statusCode, `/mcp/desktop with ${headerName}`).toBe(403);
    }

    // 4. Direct loopback request with no forwarding headers passes the loopback gate
    const directBrowser = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      pabToken,
      initPayload,
      undefined,
      undefined,
      '127.0.0.1',
    );
    expect(directBrowser.statusCode).toBe(200);

    // Direct loopback on /mcp/desktop reaches token auth (401, not 403)
    const directDesktop = await mcpJsonRpc(
      t.app,
      DESKTOP_MCP_SERVER_PATH,
      null,
      initPayload,
      undefined,
      undefined,
      '127.0.0.1',
    );
    expect(directDesktop.statusCode).toBe(401);
  });

  it('redacts browser_type text and strips browser_screenshot bytes from on-disk planner transcripts', async () => {
    const TYPED_SECRET = 'browser-typed-secret-pa277-never-on-disk';
    const llm = scripted([
      () => callTool('browser_snapshot', {}, 'c_snap'),
      () => callTool('browser_screenshot', {}, 'c_shot'),
      () => callTool('browser_type', { ref: 'e1', text: TYPED_SECRET }, 'c_type'),
      () => reply('Done typing.'),
    ]);
    await setupApp({ fetchImpl: llm.fetchImpl });
    fake.setEvaluateHandler((expr) => {
      if (expr.includes('LANDMARK_TAGS')) {
        return {
          url: 'https://example.test/form',
          title: 'Form',
          tree: '- textbox "Name" [ref=e1]',
          text: 'Name',
          refs: [{ ref: 'e1', role: 'textbox', name: 'Name', tag: 'input', inputType: 'text', isPassword: false }],
          truncated: false,
        };
      }
      if (expr.includes('scrollWidth')) {
        return { width: 800, height: 600, scrollWidth: 800, scrollHeight: 600, url: 'https://example.test/form', title: 'Form' };
      }
      if (expr.includes('isPasswordEl')) {
        return { status: 'ok', needsBackspace: false };
      }
      if (expr.includes('readyState')) {
        return { url: 'https://example.test/form', title: 'Form', readyState: 'complete' };
      }
      return undefined;
    });

    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json() as { id: string; workspaceId: string };

    const leg1 = parseEvents(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/planner/chats/${chat.id}/messages`,
          headers: authHeaders(t.cookie),
          payload: { content: 'Inspect and type into Name' },
        })
      ).payload,
    );
    const approval = leg1.find((e) => e.kind === 'permission_request');
    expect(approval).toMatchObject({ toolName: 'browser_type' });

    const leg2 = parseEvents(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/planner/chats/${chat.id}/approvals/${approval!.id}`,
          headers: authHeaders(t.cookie),
          payload: { decision: 'allow_once' },
        })
      ).payload,
    );
    expect(leg2.at(-1)).toMatchObject({ kind: 'turn_complete' });
    // Unredacted text actually reached CDP Input.insertText
    expect(fake.commands.some((c) => c.method === 'Input.insertText' && c.params.text === TYPED_SECRET)).toBe(true);

    // On-disk transcript contains NEITHER the typed text NOR JPEG screenshot bytes
    const ws = t.context.plannerWorkspaces.get(chat.workspaceId)!;
    const rawTranscript = fs.readFileSync(path.join(ws.path, '.transcripts', `${chat.id}.jsonl`), 'utf8');
    expect(rawTranscript).not.toContain(TYPED_SECRET);
    expect(rawTranscript).not.toContain('/9j/');
    expect(rawTranscript).toContain(`[redacted, ${TYPED_SECRET.length} chars]`);
    expect(logs).not.toContain(TYPED_SECRET);
    expect(logs).not.toContain('/9j/');
  });
});

describe('isDirectLoopbackRequest / isLoopbackAddress (PA-277)', () => {
  it('accepts IPv4 127.0.0.0/8, IPv6 ::1, and IPv4-mapped ::ffff:127.x addresses', () => {
    for (const addr of [
      '127.0.0.1',
      '127.0.0.0',
      '127.12.34.56',
      '127.255.255.254',
      '::1',
      '0:0:0:0:0:0:0:1',
      '0000:0000:0000:0000:0000:0000:0000:0001',
      '::ffff:127.0.0.1',
      '::FFFF:127.1.2.3',
      '0:0:0:0:0:ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:7fff:ffff',
    ]) {
      expect(isLoopbackAddress(addr), addr).toBe(true);
    }
  });

  it('rejects non-loopback and malformed addresses', () => {
    for (const addr of [
      undefined,
      '',
      ' 127.0.0.1',
      '127.0.0.1 ',
      'localhost',
      '0.0.0.0',
      '10.0.0.1',
      '192.168.1.1',
      '128.0.0.1',
      '203.0.113.10',
      '127.0.0.256',
      '127.0.1',
      '::',
      '::2',
      '::ffff:10.0.0.1',
      '::ffff:203.0.113.10',
      '::ffff:7e00:1',
      'fe80::1',
    ]) {
      expect(isLoopbackAddress(addr), String(addr)).toBe(false);
    }
  });

  it('rejects any proxy forwarding header case-insensitively and ignores forged request.ip', () => {
    expect(hasProxyForwardingHeader({})).toBe(false);
    expect(hasProxyForwardingHeader({ authorization: 'Bearer pab_123' })).toBe(false);
    expect(hasProxyForwardingHeader({ 'X-Forwarded-For': '127.0.0.1' })).toBe(true);
    expect(hasProxyForwardingHeader({ 'x-forwarded-host': 'example.com' })).toBe(true);
    expect(hasProxyForwardingHeader({ 'X-Real-IP': '127.0.0.1' })).toBe(true);
    expect(hasProxyForwardingHeader({ Forwarded: 'for=127.0.0.1' })).toBe(true);

    // Direct loopback passes
    expect(isDirectLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} })).toBe(true);
    expect(isDirectLoopbackRequest({ raw: { socket: { remoteAddress: '::1' } }, headers: {} })).toBe(true);
    expect(isDirectLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} })).toBe(true);

    // Non-loopback socket with forged ip / X-Forwarded-For fails
    expect(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '203.0.113.10' },
        headers: { 'x-forwarded-for': '127.0.0.1' },
      }),
    ).toBe(false);

    // Loopback socket (e.g. same-machine reverse proxy) with forwarding header fails
    expect(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '203.0.113.10' },
      }),
    ).toBe(false);
    expect(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '::1' },
        headers: { 'X-Real-IP': '127.0.0.1' },
      }),
    ).toBe(false);
    expect(
      isDirectLoopbackRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { forwarded: 'for=198.51.100.1' },
      }),
    ).toBe(false);
  });
});

// Real-Chromium integration tests against a local HTTP test page (skipped when
// no Chromium is installed, matching `browser-service.test.ts`).
const realChromium = findChromiumExecutable();
describe.skipIf(realChromium === null)('Browser toolset against real Chromium on a local test page (PA-277)', () => {
  let site: http.Server;
  let siteUrl: string;
  let t: TestApp;
  let realDataDir: string;

  async function startLocalFormSite(): Promise<void> {
    realDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa277-real-'));
    site = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (parsed.pathname === '/submitted') {
        const name = parsed.searchParams.get('name') ?? '';
        const email = parsed.searchParams.get('email') ?? '';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Submitted</title></head><body>
          <h1>Form Submitted</h1>
          <p id="summary">Hello ${escapeHtml(name)} (${escapeHtml(email)})</p>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Local Test Form</title></head><body>
        <h1>Contact Form</h1>
        <form action="/submitted" method="GET">
          <label for="name">Full Name</label>
          <input id="name" name="name" type="text" placeholder="Your name" />
          <label for="email">Email Address</label>
          <input id="email" name="email" type="email" placeholder="you@example.com" />
          <label for="secret">Account Password</label>
          <input id="secret" name="secret" type="password" />
          <button type="submit">Send Form</button>
        </form>
      </body></html>`);
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', () => resolve()));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    await t?.cleanup();
    if (site) {
      site.closeAllConnections();
      await new Promise<void>((resolve) => site.close(() => resolve()));
    }
    if (realDataDir) fs.rmSync(realDataDir, { recursive: true, force: true });
    realDataDir = '';
  });

  it('Pocket Agent fills and submits a form on a local test page (approval shown for submit, password refused, refs invalidated on nav)', async () => {
    await startLocalFormSite();

    let step = 0;
    const refs = { name: '', email: '', password: '', submit: '' };
    const fetchImpl = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as LlmBody;
      step += 1;
      if (step === 1) {
        return callTool('browser_navigate', { url: `${siteUrl}/` }, 'call_nav');
      }
      if (step === 2) {
        return callTool('browser_snapshot', {}, 'call_snap1');
      }
      if (step === 3) {
        // Parse the real accessibility tree returned by Chromium to discover refs dynamically
        const lastTool = [...body.messages].reverse().find((m) => m.role === 'tool');
        const snapPayload = JSON.parse(String(lastTool?.content ?? '{}')) as { snapshot?: string };
        const snapText = snapPayload.snapshot ?? '';
        refs.name = /"Full Name" \[ref=(e\d+)\]/.exec(snapText)?.[1] ?? '';
        refs.email = /"Email Address" \[ref=(e\d+)\]/.exec(snapText)?.[1] ?? '';
        refs.password = /"Account Password" \[ref=(e\d+)\]/.exec(snapText)?.[1] ?? '';
        refs.submit = /"Send Form" \[ref=(e\d+)\]/.exec(snapText)?.[1] ?? '';
        expect(refs.name).toMatch(/^e\d+$/);
        expect(refs.email).toMatch(/^e\d+$/);
        expect(refs.password).toMatch(/^e\d+$/);
        expect(refs.submit).toMatch(/^e\d+$/);
        return callTool('browser_type', { ref: refs.name, text: 'Ada Lovelace' }, 'call_name');
      }
      if (step === 4) {
        return callTool('browser_type', { ref: refs.email, text: 'ada@example.test' }, 'call_email');
      }
      if (step === 5) {
        // Attempt typing into password field — must be refused
        return callTool('browser_type', { ref: refs.password, text: 'never-typed' }, 'call_pwd');
      }
      if (step === 6) {
        return callTool('browser_click', { ref: refs.submit }, 'call_submit');
      }
      if (step === 7) {
        // Reusing stale ref after form navigation must fail cleanly
        return callTool('browser_click', { ref: refs.submit }, 'call_stale');
      }
      if (step === 8) {
        return callTool('browser_snapshot', {}, 'call_snap2');
      }
      return reply('Form submitted and verified.');
    });

    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      fetchImpl as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { browserOptions: { dataDir: realDataDir, findExecutable: () => realChromium } },
    );
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://llm.example.com' },
    });
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json() as { id: string };

    const seenApprovals: string[] = [];
    const allEvents: Array<{ kind: string; [key: string]: unknown }> = [];

    let leg = parseEvents(
      (
        await t.app.inject({
          method: 'POST',
          url: `/api/planner/chats/${chat.id}/messages`,
          headers: authHeaders(t.cookie),
          payload: { content: 'Fill and submit the contact form.' },
        })
      ).payload,
    );
    allEvents.push(...leg);

    // Approve each mutating action as the planner pauses on it (including submit!)
    for (let guard = 0; guard < 10; guard++) {
      const approval = leg.find((e) => e.kind === 'permission_request');
      if (!approval) break;
      seenApprovals.push(String(approval.toolName));
      leg = parseEvents(
        (
          await t.app.inject({
            method: 'POST',
            url: `/api/planner/chats/${chat.id}/approvals/${approval.id}`,
            headers: authHeaders(t.cookie),
            payload: { decision: 'allow_once' },
          })
        ).payload,
      );
      allEvents.push(...leg);
    }

    // Approvals were shown for navigate, typing, and submit click — never for snapshot!
    expect(seenApprovals).toContain('browser_navigate');
    expect(seenApprovals).toContain('browser_type');
    expect(seenApprovals).toContain('browser_click');
    expect(seenApprovals).not.toContain('browser_snapshot');

    // Password refusal verified
    const pwdResult = allEvents.find((e) => e.kind === 'tool_result' && e.toolUseId === 'call_pwd');
    expect(pwdResult).toMatchObject({
      isError: true,
      content: expect.stringContaining('request_browser_help'),
    });

    // Stale ref after form submission navigation verified
    const staleResult = allEvents.find((e) => e.kind === 'tool_result' && e.toolUseId === 'call_stale');
    expect(staleResult).toMatchObject({
      isError: true,
      content: expect.stringContaining('browser_snapshot'),
    });

    // Final snapshot read the real submitted confirmation page from Chromium
    const snap2 = allEvents.find((e) => e.kind === 'tool_result' && e.toolUseId === 'call_snap2');
    expect(snap2).toMatchObject({ isError: false });
    expect(String(snap2!.content)).toContain('Form Submitted');
    expect(String(snap2!.content)).toContain('Hello Ada Lovelace (ada@example.test)');
  }, 60_000);

  it('coding agent reads a local test page via the attached Browser MCP server', async () => {
    await startLocalFormSite();
    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { browserOptions: { dataDir: realDataDir, findExecutable: () => realChromium } },
    );

    const browserId = t.context.browsers.scopeForCwd(t.projectDir)!;
    expect(browserId).toMatch(/^project-/);
    const { token } = t.context.browserMcpAttach.issue('sess-real-mcp', browserId, 'TestProject');

    const initRes = await mcpJsonRpc(t.app, BROWSER_MCP_SERVER_PATH, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '1.0' } },
    });
    expect(initRes.statusCode).toBe(200);
    const mcpSessionId = String(initRes.headers['mcp-session-id']);

    // Navigate to local page
    const navRes = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      token,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: `${siteUrl}/` } } },
      mcpSessionId,
    );
    const navBody = parseMcpBody(navRes) as { result: { isError?: boolean; structuredContent?: { title: string } } };
    expect(navBody.result.isError).not.toBe(true);
    expect(navBody.result.structuredContent?.title).toBe('Local Test Form');

    // Read page via browser_snapshot (accessibility tree + text, password marked)
    const snapRes = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      token,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } },
      mcpSessionId,
    );
    const snapBody = parseMcpBody(snapRes) as {
      result: { isError?: boolean; structuredContent?: { snapshot: string; elementCount: number } };
    };
    expect(snapBody.result.isError).not.toBe(true);
    expect(snapBody.result.structuredContent!.elementCount).toBeGreaterThanOrEqual(4);
    expect(snapBody.result.structuredContent!.snapshot).toContain('Contact Form');
    expect(snapBody.result.structuredContent!.snapshot).toContain('Full Name');
    expect(snapBody.result.structuredContent!.snapshot).toContain('[password - use request_browser_help]');

    // Capture a real capped JPEG screenshot
    const shotRes = await mcpJsonRpc(
      t.app,
      BROWSER_MCP_SERVER_PATH,
      token,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_screenshot', arguments: {} } },
      mcpSessionId,
    );
    const shotBody = parseMcpBody(shotRes) as {
      result: { isError?: boolean; content: Array<{ type: string; mimeType?: string; data?: string }> };
    };
    expect(shotBody.result.isError).not.toBe(true);
    const img = shotBody.result.content.find((c) => c.type === 'image');
    expect(img?.mimeType).toBe('image/jpeg');
    expect(Buffer.from(img!.data!, 'base64').byteLength).toBeGreaterThan(500);
  }, 60_000);
});

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
