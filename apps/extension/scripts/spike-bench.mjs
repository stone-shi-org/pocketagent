#!/usr/bin/env node
/**
 * PA-214 (Page Watch Phase 0): Empirical Chrome 155 spike harness.
 *
 * Runs against real Playwright Chromium (`--headless=new`) with the built
 * unpacked MV3 extension (`apps/extension/dist`) and a real scratch PocketAgent
 * backend (`apps/server/dist/app.js`):
 *
 *   1. Side-panel `/embed/` iframe framing + `SameSite=Strict` cookie behavior
 *      (with host_permissions, pre-logged-in top-level cookie, login-in-iframe,
 *      control without host_permissions, negative framing tests, SSE streaming,
 *      and PlannerChatPane layout metrics at 360px / 380px / 400px).
 *   2. DOM snapshot + diff measurements across 5 realistic site fixtures:
 *      chat app, Monaco/CoderPad virtualised editor, Google Docs canvas,
 *      Meet/Zoom web chat, and long-scrolling SPA.
 *   3. Offscreen AudioWorklet + playback re-routing smoke check in Chrome 155.
 *
 * Never touches production state or production servers. Everything runs in
 * ephemeral temp directories and loopback ephemeral ports, cleaned up on exit.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const extDistDir = path.resolve(repoRoot, 'apps/extension/dist');
const webDistDir = path.resolve(repoRoot, 'apps/web/dist');

const { buildApp } = await import(path.resolve(repoRoot, 'apps/server/dist/app.js'));
const { loadConfig } = await import(path.resolve(repoRoot, 'apps/server/dist/config/index.js'));
const { openDatabase } = await import(path.resolve(repoRoot, 'apps/server/dist/db/index.js'));

const TEST_TOKEN = 'phase0-spike-token-long-enough-1234567890';

function findChromeExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_BIN,
    '/opt/pw-browsers/chromium-1247/chrome-linux64/chrome',
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1234/chrome-linux64/chrome'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

/** Minimal streaming OpenAI-compatible fake LLM server on loopback. */
async function startFakeLlmServer() {
  const server = http.createServer(async (req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'spike-fast' }, { id: 'spike-strong' }] }));
      return;
    }
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      const model = body.model ?? 'spike-fast';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const tokens = [
        'Streaming ',
        'reply ',
        'from ',
        `${model}: `,
        'side-panel ',
        'SSE ',
        'works ',
        'end-to-end.',
      ];
      for (const t of tokens) {
        const frame = {
          id: 'chatcmpl-spike',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: t }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        await new Promise((r) => setTimeout(r, 25));
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-spike',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 42, completion_tokens: tokens.length },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Launch real Chrome 155 with an unpacked MV3 extension and discover its real extension ID. */
async function launchWithExtension(extensionDir) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-spike-chrome-'));
  const executablePath = findChromeExecutable();
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    viewport: { width: 380, height: 800 },
    args: [
      '--headless=new',
      '--no-sandbox',
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
    ],
  });

  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
  }
  const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(sw.url());
  if (!match) {
    throw new Error(`Could not extract extension ID from service worker URL: ${sw.url()}`);
  }
  const extensionId = match[1];

  return {
    context,
    extensionId,
    async close() {
      await context.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

/** Start a real scratch PocketAgent server configured with `extensionId` and a fake LLM. */
async function startScratchServer({ extensionId, llmBaseUrl }) {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-spike-srv-')));
  const wsDir = path.join(tmpRoot, 'workspace');
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    HOST: '127.0.0.1',
    PORT: '8787',
    POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
    POCKETAGENT_WORKSPACE_ROOTS: wsDir,
    POCKETAGENT_DATA_DIR: dataDir,
    POCKETAGENT_WEB_DIST: webDistDir,
    POCKETAGENT_COOKIE_SECURE: 'false',
    POCKETAGENT_EXTENSION_ID: extensionId,
    POCKETAGENT_SHELL: '/bin/bash',
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  });

  const db = openDatabase(config.databasePath);
  const { app, context } = await buildApp({
    config,
    db,
    serveStatic: true,
    plannerAiTitles: false,
    enableDocWorkspaceWatchers: false,
    enableNotesSync: false,
    disableAttachmentRetention: true,
    browserOptions: { findExecutable: () => null },
  });

  const recordedHeaders = [];
  app.addHook('onRequest', async (req) => {
    const cleanUrl = req.url.split('?')[0];
    if (cleanUrl === '/embed' || cleanUrl === '/embed/' || cleanUrl.startsWith('/api/')) {
      recordedHeaders.push({
        method: req.method,
        url: cleanUrl,
        hasCookie: Boolean(req.headers.cookie && req.headers.cookie.includes('pocketagent_sid=')),
        origin: req.headers.origin ?? null,
        secFetchSite: req.headers['sec-fetch-site'] ?? null,
        secFetchDest: req.headers['sec-fetch-dest'] ?? null,
      });
    }
  });

  // Configure fake LLM provider & model + create a test Pocket Agent chat.
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { token: TEST_TOKEN },
  });
  const sidCookie = `${loginRes.cookies[0].name}=${loginRes.cookies[0].value}`;

  const createProvRes = await app.inject({
    method: 'POST',
    url: '/api/planner/providers',
    headers: { cookie: sidCookie },
    payload: {
      label: 'Spike Fake LLM',
      kind: 'openai-compatible',
      baseUrl: llmBaseUrl,
    },
  });
  if (createProvRes.statusCode >= 300) {
    throw new Error(`Provider creation failed: ${createProvRes.statusCode} ${createProvRes.body}`);
  }
  const provJson = createProvRes.json();
  const providerId = provJson.provider?.id ?? provJson.id;

  const modelRes = await app.inject({
    method: 'POST',
    url: '/api/planner/models',
    headers: { cookie: sidCookie },
    payload: {
      providerId,
      modelId: 'spike-fast',
      label: 'Spike Fast',
    },
  });
  if (modelRes.statusCode >= 300) {
    throw new Error(`Model creation failed: ${modelRes.statusCode} ${modelRes.body}`);
  }
  const modelJson = modelRes.json();
  const modelRowId = modelJson.model?.id ?? modelJson.id;

  const ws = context.plannerWorkspaces.getDefault();
  const chat = context.plannerChats.create({
    workspaceId: ws.id,
    title: 'Page Watch Spike Chat',
    modelId: modelRowId,
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    app,
    context,
    baseUrl,
    chatId: chat.id,
    sidCookie,
    recordedHeaders,
    async close() {
      await app.close();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// Experiment 1: Side-panel iframe + SameSite=Strict cookie + login + SSE + layout
// ============================================================================
async function runEmbedAndCookieExperiment(llmBaseUrl) {
  const results = {};

  // ---- 1A + 1E: Extension WITH host_permissions: login INSIDE iframe, SSE, layout ----
  {
    const chrome = await launchWithExtension(extDistDir);
    const srv = await startScratchServer({ extensionId: chrome.extensionId, llmBaseUrl });
    try {
      const page = await chrome.context.newPage();
      await page.setViewportSize({ width: 380, height: 800 });

      const sidepanelUrl = `chrome-extension://${chrome.extensionId}/sidepanel.html?server=${encodeURIComponent(srv.baseUrl)}&chatId=${encodeURIComponent(srv.chatId)}`;
      await page.goto(sidepanelUrl, { waitUntil: 'domcontentloaded' });

      const frameEl = page.locator('#pa-frame');
      await frameEl.waitFor({ state: 'visible', timeout: 10_000 });
      const frame = page.frameLocator('#pa-frame');

      // Wait for LoginPage inside the iframe
      await frame.locator('input#token').waitFor({ state: 'visible', timeout: 15_000 });
      const loginRenderedInsideIframe = true;

      // Sign in INSIDE the iframe
      await frame.locator('input#token').fill(TEST_TOKEN);
      await frame.locator('button[type="submit"]').click();

      // Wait for PlannerChatPane composer to appear inside the iframe
      const promptBox = frame.locator('textarea').first();
      await promptBox.waitFor({ state: 'visible', timeout: 15_000 });

      // Check auth persistence inside iframe after reload
      await page.reload({ waitUntil: 'domcontentloaded' });
      await frame.locator('textarea').first().waitFor({ state: 'visible', timeout: 15_000 });
      const cookieSentOnReloadInsideIframe = true;

      // Check active-turn SSE streaming inside iframe
      await frame.locator('textarea').first().fill('Hello from side panel iframe');
      await frame.locator('textarea').first().press('Enter');
      await frame
        .getByText('side-panel SSE works end-to-end.', { exact: false })
        .waitFor({ state: 'visible', timeout: 15_000 });
      const activeTurnSseWorked = true;

      // Wait for first turn to settle cleanly before triggering out-of-band turn.
      for (let i = 0; i < 40 && srv.context.plannerChats.isBusy(srv.chatId); i++) {
        await page.waitForTimeout(50);
      }

      // Check observer SSE (`GET /api/planner/chats/:id/events`) receives a turn
      // triggered out-of-band on the server (exactly how Page Watch will push answers).
      const oobRes = await fetch(`${srv.baseUrl}/api/planner/chats/${srv.chatId}/messages`, {
        method: 'POST',
        headers: {
          cookie: srv.sidCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: 'Out-of-band watch question' }),
      });
      if (!oobRes.ok) {
        throw new Error(`Out-of-band message failed: ${oobRes.status} ${await oobRes.text()}`);
      }
      // Consume the streaming response to completion so the turn runs cleanly.
      await oobRes.text();
      await frame
        .getByText('Out-of-band watch question', { exact: false })
        .waitFor({ state: 'visible', timeout: 15_000 });
      const observerSseWorked = true;

      // Measure PlannerChatPane usability at 360px, 380px, 400px
      const layoutMetrics = [];
      for (const width of [360, 380, 400]) {
        await page.setViewportSize({ width, height: 800 });
        await page.waitForTimeout(150);
        const iframeHandle = await page.locator('#pa-frame').elementHandle();
        const contentFrame = await iframeHandle.contentFrame();
        const metrics = await contentFrame.evaluate(() => {
          const docEl = document.documentElement;
          const body = document.body;
          const textarea = document.querySelector('textarea');
          const header = document.querySelector('.planner-chat-header');
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
              clippedRight: r.right > window.innerWidth + 1,
            };
          };
          const buttons = Array.from(document.querySelectorAll('button')).map((b) => {
            const r = b.getBoundingClientRect();
            return {
              label: (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 32),
              w: Math.round(r.width),
              h: Math.round(r.height),
              clippedRight: r.right > window.innerWidth + 1,
            };
          });
          const clippedButtons = buttons.filter((b) => b.w > 0 && b.clippedRight);
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            horizontalOverflowPx: Math.max(0, docEl.scrollWidth - window.innerWidth),
            bodyScrollWidth: body.scrollWidth,
            header: rectOf(header),
            textarea: rectOf(textarea),
            visibleButtonCount: buttons.filter((b) => b.w > 0).length,
            clippedButtons,
            isEmbeddedClassPresent: Boolean(document.querySelector('.planner-chat-pane--embedded')),
          };
        });
        layoutMetrics.push({ panelWidthPx: width, ...metrics });
      }

      // Negative test 1D-a: framing `/` (not `/embed/`) from the SAME extension must be blocked by Chrome
      await page.evaluate((srvUrl) => {
        const ifr = document.createElement('iframe');
        ifr.id = 'neg-root-frame';
        ifr.src = `${srvUrl}/`;
        document.body.appendChild(ifr);
      }, srv.baseUrl);
      await page.waitForTimeout(1200);
      const negFrameHandle = await page.locator('#neg-root-frame').elementHandle();
      const negFrame = await negFrameHandle.contentFrame();
      const rootBlocked = {
        blockedByBrowser: !negFrame || negFrame.url().startsWith('chrome-error://') || negFrame.url() === 'about:blank',
        observedFrameUrl: negFrame ? negFrame.url() : null,
      };

      // Inspect exact recorded headers for /api/auth/me and /api/planner/chats/:id/events
      const authMeHits = srv.recordedHeaders.filter((h) => h.url === '/api/auth/me');
      const eventsHits = srv.recordedHeaders.filter((h) => h.url.endsWith('/events'));
      const embedHits = srv.recordedHeaders.filter((h) => h.url === '/embed/');

      results.withHostPermissions = {
        extensionId: chrome.extensionId,
        loginRenderedInsideIframe,
        cookieSentOnReloadInsideIframe,
        activeTurnSseWorked,
        observerSseWorked,
        embedHeaderSample: embedHits[0] ?? null,
        authMeAfterLogin: authMeHits[authMeHits.length - 1] ?? null,
        eventsSseHeaderSample: eventsHits[0] ?? null,
        layoutMetrics,
        rootFrameCheckNote: rootBlocked,
      };
    } finally {
      await srv.close();
      await chrome.close();
    }
  }

  // ---- 1B: Pre-existing top-level SameSite=Strict cookie -> opened in extension iframe ----
  {
    const chrome = await launchWithExtension(extDistDir);
    const srv = await startScratchServer({ extensionId: chrome.extensionId, llmBaseUrl });
    try {
      const topPage = await chrome.context.newPage();
      await topPage.goto(`${srv.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await topPage.locator('input#token').waitFor({ state: 'visible', timeout: 15_000 });
      await topPage.locator('input#token').fill(TEST_TOKEN);
      await topPage.locator('button[type="submit"]').click();
      await topPage.waitForTimeout(800);

      // Now open the extension sidepanel iframe pointing to `/embed/#/planner/<chatId>`
      const spPage = await chrome.context.newPage();
      await spPage.setViewportSize({ width: 380, height: 800 });
      await spPage.goto(
        `chrome-extension://${chrome.extensionId}/sidepanel.html?server=${encodeURIComponent(srv.baseUrl)}&chatId=${encodeURIComponent(srv.chatId)}`,
        { waitUntil: 'domcontentloaded' },
      );

      const frame = spPage.frameLocator('#pa-frame');
      let skippedLogin = false;
      try {
        await frame.locator('textarea').first().waitFor({ state: 'visible', timeout: 8_000 });
        skippedLogin = true;
      } catch {
        skippedLogin = false;
      }

      const authMeFromIframe = srv.recordedHeaders
        .filter((h) => h.url === '/api/auth/me')
        .slice(-1)[0];

      results.preExistingTopLevelCookieWithHostPerms = {
        skippedLoginInsideIframe: skippedLogin,
        lastAuthMeHeader: authMeFromIframe ?? null,
      };
    } finally {
      await srv.close();
      await chrome.close();
    }
  }

  // ---- 1C: CONTROL — Extension WITHOUT host_permissions ----
  {
    const noPermDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ext-noperm-'));
    fs.cpSync(extDistDir, noPermDir, { recursive: true });
    const manifestPath = path.join(noPermDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.host_permissions = [];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const chrome = await launchWithExtension(noPermDir);
    const srv = await startScratchServer({ extensionId: chrome.extensionId, llmBaseUrl });
    try {
      // Log in at top-level first
      const topPage = await chrome.context.newPage();
      await topPage.goto(`${srv.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await topPage.locator('input#token').waitFor({ state: 'visible', timeout: 15_000 });
      await topPage.locator('input#token').fill(TEST_TOKEN);
      await topPage.locator('button[type="submit"]').click();
      await topPage.waitForTimeout(800);

      // Open extension sidepanel iframe WITHOUT host_permissions
      const spPage = await chrome.context.newPage();
      await spPage.setViewportSize({ width: 380, height: 800 });
      await spPage.goto(
        `chrome-extension://${chrome.extensionId}/sidepanel.html?server=${encodeURIComponent(srv.baseUrl)}&chatId=${encodeURIComponent(srv.chatId)}`,
        { waitUntil: 'domcontentloaded' },
      );

      const frame = spPage.frameLocator('#pa-frame');
      let sawLoginForm = false;
      let skippedLogin = false;
      await spPage.waitForTimeout(2000);
      if (await frame.locator('input#token').isVisible().catch(() => false)) {
        sawLoginForm = true;
      } else if (await frame.locator('textarea').first().isVisible().catch(() => false)) {
        skippedLogin = true;
      }

      // Also test if logging in INSIDE the iframe works without host_permissions
      let loginInsideIframePersists = false;
      if (sawLoginForm) {
        await frame.locator('input#token').fill(TEST_TOKEN);
        await frame.locator('button[type="submit"]').click();
        await spPage.waitForTimeout(1500);
        // After login, reload iframe to check if cookie is actually sent on subsequent requests
        await spPage.reload({ waitUntil: 'domcontentloaded' });
        await spPage.waitForTimeout(1500);
        loginInsideIframePersists = await frame
          .locator('textarea')
          .first()
          .isVisible()
          .catch(() => false);
      }

      const authMeCalls = srv.recordedHeaders.filter((h) => h.url === '/api/auth/me');

      results.controlWithoutHostPermissions = {
        extensionId: chrome.extensionId,
        sawLoginFormDespiteTopLevelSession: sawLoginForm,
        skippedLogin,
        loginInsideIframePersistsOnReload: loginInsideIframePersists,
        authMeCalls: authMeCalls.slice(-3),
      };
    } finally {
      await srv.close();
      await chrome.close();
      fs.rmSync(noPermDir, { recursive: true, force: true });
    }
  }

  return results;
}

// ============================================================================
// Experiment 2: DOM Snapshot + Diff on 5 realistic site fixtures in Chrome 155
// ============================================================================
function buildFixtureHtml(siteKind) {
  switch (siteKind) {
    case 'chat-app':
      return `<!doctype html><html><head><title>Team Chat — #engineering</title></head><body>
        <header><h1>#engineering</h1><span id="presence" class="presence">14 online</span></header>
        <main role="log" id="messages">
          ${Array.from(
            { length: 25 },
            (_, i) =>
              `<div class="msg" data-message-id="msg-${i + 1}"><strong>User${(i % 4) + 1}</strong> <span class="ts">${25 - i}m ago</span><p>Message ${i + 1}: discussing API latency budgets and retry backoff.</p></div>`,
          ).join('\n')}
        </main>
        <div id="typing" role="status"></div>
        <footer>
          <input id="chat-input" type="text" placeholder="Message #engineering" />
          <input id="secret-pass" type="password" value="SuperSecretPassword123" />
          <input id="cc-field" autocomplete="cc-number" value="4111-1111-1111-1111" />
        </footer>
        <script>
          let tick = 0;
          setInterval(() => {
            tick++;
            // Realistic chat idle churn: relative timestamps + typing indicator + presence dot
            const ts = document.querySelector('[data-message-id="msg-25"] .ts');
            if (ts) ts.textContent = (1 + tick) + 'm ago';
            const typing = document.getElementById('typing');
            if (typing) typing.textContent = tick % 2 === 0 ? 'Alice is typing...' : '';
          }, 2000);
          window.__triggerSubstantiveChange = () => {
            const log = document.getElementById('messages');
            const d = document.createElement('div');
            d.className = 'msg';
            d.setAttribute('data-message-id', 'msg-26');
            d.innerHTML = '<strong>Interviewer</strong> <span class="ts">just now</span><p>Question: How would you prevent thundering herds when a cache key expires under high concurrency?</p>';
            log.appendChild(d);
          };
        </script>
      </body></html>`;

    case 'monaco-editor':
      return `<!doctype html><html><head><title>CoderPad — Algorithm Interview</title><style>
        .monaco-editor { font-family: monospace; position: relative; height: 400px; overflow: hidden; }
        .view-line { position: absolute; left: 0; right: 0; height: 20px; }
      </style></head><body>
        <header><h2>Problem: LRU Cache</h2><span id="timer">29:59</span></header>
        <section id="prompt"><p>Design a data structure that follows the constraints of a Least Recently Used (LRU) cache with O(1) get and put.</p></section>
        <div class="monaco-editor" data-virtualized="true">
          <div class="view-lines" id="view-lines"></div>
          <div class="cursor" id="cursor" style="opacity: 1"></div>
        </div>
        <script>
          // 120-line file, only 20 lines rendered in virtualised viewport at a time
          const allLines = Array.from({ length: 120 }, (_, i) => (i + 1) + ': function step' + i + '(x) { return x * 2; }');
          let scrollTopLine = 0;
          function renderViewport() {
            const vl = document.getElementById('view-lines');
            vl.innerHTML = '';
            for (let i = 0; i < 20; i++) {
              const lineIdx = scrollTopLine + i;
              const div = document.createElement('div');
              div.className = 'view-line';
              div.style.top = (lineIdx * 20) + 'px';
              div.innerHTML = '<span>' + allLines[lineIdx] + '</span>';
              vl.appendChild(div);
            }
          }
          renderViewport();
          let sec = 59;
          setInterval(() => {
            // Cursor blink (attribute-only) + countdown timer text tick
            const c = document.getElementById('cursor');
            c.style.opacity = c.style.opacity === '1' ? '0' : '1';
            sec = Math.max(0, sec - 1);
            document.getElementById('timer').textContent = '29:' + String(sec).padStart(2, '0');
          }, 1000);
          window.__triggerSubstantiveChange = () => {
            allLines[3] = '4: // Follow-up: make get() and put() thread-safe and add TTL eviction';
            renderViewport();
          };
          window.__triggerScroll = () => {
            scrollTopLine = 40;
            renderViewport();
          };
          window.__totalLogicalLines = allLines.length;
        </script>
      </body></html>`;

    case 'google-docs-canvas':
      return `<!doctype html><html><head><title>Design Doc — Google Docs</title></head><body>
        <header id="docs-chrome">
          <div role="heading">System Design Interview Notes</div>
          <div id="save-status" role="status">Saved to Drive</div>
        </header>
        <main id="kix-appview">
          <canvas class="kix-canvas-tile-content" id="doc-canvas" width="816" height="1056"></canvas>
          <div id="comments-sidebar">
            <div data-item-id="comment-1"><p>Reviewer: Can you clarify the replication lag bound?</p></div>
          </div>
        </main>
        <script>
          const ctx = document.getElementById('doc-canvas').getContext('2d');
          ctx.font = '16px sans-serif';
          ctx.fillText('Question 1: Design a globally distributed ID generator.', 40, 60);
          ctx.fillText('Requirements: 100k IDs/sec, roughly time-ordered, 64-bit.', 40, 90);
          let saving = false;
          setInterval(() => {
            saving = !saving;
            document.getElementById('save-status').textContent = saving ? 'Saving...' : 'Saved to Drive';
          }, 3000);
          window.__triggerSubstantiveChange = () => {
            // Canvas-only edit (invisible to DOM!) + one DOM comment
            ctx.fillText('Question 2: How do you handle clock skew across regions?', 40, 130);
            const sb = document.getElementById('comments-sidebar');
            const c = document.createElement('div');
            c.setAttribute('data-item-id', 'comment-2');
            c.innerHTML = '<p>Reviewer: Added follow-up on clock skew in the doc body.</p>';
            sb.appendChild(c);
          };
        </script>
      </body></html>`;

    case 'meet-web-chat':
      return `<!doctype html><html><head><title>Meet — abc-defg-hij</title></head><body>
        <header>
          <span id="meeting-clock">10:15:00</span>
          <span id="participant-count">4 participants</span>
        </header>
        <section id="video-tiles">
          <div class="tile active-speaker" data-item-id="tile-1"><span>Alex (Host)</span></div>
          <div class="tile" data-item-id="tile-2"><span>Jordan</span></div>
        </section>
        <aside id="in-call-chat" role="log">
          <div data-message-id="mc-1"><strong>Alex</strong> <span>10:12 AM</span><p>Welcome everyone, dropping the link in chat.</p></div>
          <div data-message-id="mc-2"><strong>Jordan</strong> <span>10:14 AM</span><p>Can we review the rollback plan before launch?</p></div>
        </aside>
        <div id="live-captions" aria-live="polite">
          <p data-item-id="cap-1">Alex: Let us walk through the architecture diagram first.</p>
        </div>
        <script>
          let s = 0;
          setInterval(() => {
            s++;
            document.getElementById('meeting-clock').textContent = '10:15:' + String(s).padStart(2, '0');
            // Speaking ring class toggle (attribute-only)
            const t1 = document.querySelector('[data-item-id="tile-1"]');
            t1.classList.toggle('speaking');
          }, 1000);
          window.__triggerSubstantiveChange = () => {
            const chat = document.getElementById('in-call-chat');
            const m = document.createElement('div');
            m.setAttribute('data-message-id', 'mc-3');
            m.innerHTML = '<strong>Alex</strong> <span>10:15 AM</span><p>What is the p99 latency target for the checkout service?</p>';
            chat.appendChild(m);
            const cap = document.querySelector('[data-item-id="cap-1"]');
            cap.textContent = 'Alex: Also what happens if the primary region goes down?';
          };
        </script>
      </body></html>`;

    case 'long-spa':
      return `<!doctype html><html><head><title>Support Queue — Long Scrolling SPA</title></head><body>
        <header><nav>Support Portal</nav><span id="ticker">Updated 1s ago</span></header>
        <div id="promo-banner" data-item-id="promo"><span>Tip: Press / to search docs</span></div>
        <main id="feed">
          ${Array.from(
            { length: 220 },
            (_, i) =>
              `<article data-item-id="ticket-${i + 1}"><h3>Ticket #${1000 + i}</h3><p>Customer inquiry ${i + 1}: asking about SSO SAML configuration and webhook retries.</p><span class="age">${i + 1}m ago</span></article>`,
          ).join('\n')}
        </main>
        <script>
          let s = 1;
          const tips = ['Tip: Press / to search docs', 'Tip: Use tags to filter urgent tickets', 'Tip: Export reports from Settings'];
          setInterval(() => {
            s++;
            document.getElementById('ticker').textContent = 'Updated ' + s + 's ago';
            if (s % 3 === 0) {
              document.querySelector('#promo-banner span').textContent = tips[(s / 3) % tips.length];
            }
          }, 1000);
          window.__triggerSubstantiveChange = () => {
            const feed = document.getElementById('feed');
            const art = document.createElement('article');
            art.setAttribute('data-item-id', 'ticket-221');
            art.innerHTML = '<h3>Ticket #1221</h3><p>Urgent customer question: Why does our webhook return 403 forbidden_origin from Jira Data Center?</p><span class="age">just now</span>';
            feed.prepend(art);
          };
        </script>
      </body></html>`;
  }
}

async function runDomDiffExperiment() {
  const executablePath = findChromeExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--headless=new', '--no-sandbox'],
  });

  // Bundle dom-diff.ts into a browser-evaluable IIFE using Vite (direct devDependency).
  const { build } = await import('vite');
  const bundled = await build({
    configFile: false,
    logLevel: 'silent',
    root: path.resolve(repoRoot, 'apps/extension'),
    publicDir: false,
    build: {
      write: false,
      target: 'es2022',
      lib: {
        entry: path.resolve(repoRoot, 'apps/extension/src/dom-diff.ts'),
        name: 'DomDiffSpike',
        formats: ['iife'],
        fileName: () => 'dom-diff.js',
      },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const outputChunk = (Array.isArray(bundled) ? bundled[0] : bundled).output[0];
  const domDiffBundleJs = outputChunk.code;

  const sites = ['chat-app', 'monaco-editor', 'google-docs-canvas', 'meet-web-chat', 'long-spa'];
  const siteResults = [];

  try {
    for (const site of sites) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.setContent(buildFixtureHtml(site), { waitUntil: 'domcontentloaded' });
      await page.addScriptTag({ content: domDiffBundleJs });

      // Focus an editable input on chat-app to verify active-input redaction
      if (site === 'chat-app') {
        await page.locator('#chat-input').focus();
        await page.locator('#chat-input').fill('Drafting private message');
      }

      // Observe idle noise for 6 seconds in both RAW and FILTERED modes simultaneously
      const idleWindowMs = 6000;
      await page.evaluate(() => {
        window.__rawDeltas = [];
        window.__filteredDeltas = [];
        window.__suppressedTotal = 0;

        window.__rawObs = new window.DomDiffSpike.DomWatchObserver(document, {
          debounceMs: 400,
          suppressVolatileClockUpdates: false,
          onDelta: (delta) => window.__rawDeltas.push(delta),
        });
        window.__filtObs = new window.DomDiffSpike.DomWatchObserver(document, {
          debounceMs: 400,
          suppressVolatileClockUpdates: true,
          onDelta: (delta, rawDiff) => {
            window.__filteredDeltas.push(delta);
            window.__suppressedTotal += rawDiff.suppressedNoiseCount;
          },
        });
        window.__rawObs.start();
        window.__filtObs.start();
      });

      await page.waitForTimeout(idleWindowMs);

      const idleMetrics = await page.evaluate(() => {
        // seq 0 is baseline; seq >= 1 during idle window are spurious idle diffs
        const rawIdle = window.__rawDeltas.slice(1);
        const filtIdle = window.__filteredDeltas.slice(1);
        const baseline = window.__rawDeltas[0];
        return {
          baselineBlocks: baseline?.diagnostics?.totalBlocks ?? 0,
          baselineBytes: baseline?.diagnostics?.deltaBytes ?? 0,
          canvasDetected: baseline?.diagnostics?.canvasDetected ?? false,
          virtualizedDetected: baseline?.diagnostics?.virtualizedDetected ?? false,
          redactedCount: baseline?.diagnostics?.redactedCount ?? 0,
          baselineContainsSecret: JSON.stringify(baseline).includes('SuperSecretPassword123') ||
            JSON.stringify(baseline).includes('4111-1111-1111-1111') ||
            JSON.stringify(baseline).includes('Drafting private message'),
          rawIdleCount: rawIdle.length,
          filteredIdleCount: filtIdle.length,
          rawIdleAvgBytes:
            rawIdle.length > 0
              ? Math.round(rawIdle.reduce((s, d) => s + (d.diagnostics?.deltaBytes ?? 0), 0) / rawIdle.length)
              : 0,
        };
      });

      // Now trigger substantive change and capture incremental delta
      await page.evaluate(() => {
        window.__beforeSubCount = window.__filteredDeltas.length;
        window.__triggerSubstantiveChange();
      });
      await page.waitForTimeout(600);

      let monacoScrollDelta = null;
      if (site === 'monaco-editor') {
        await page.evaluate(() => {
          window.__beforeScrollCount = window.__filteredDeltas.length;
          window.__triggerScroll();
          window.__filtObs.flush();
        });
        monacoScrollDelta = await page.evaluate(() => {
          const d = window.__filteredDeltas.slice(window.__beforeScrollCount);
          return d.map((x) => ({
            added: x.added.length,
            removed: x.removedKeys.length,
            bytes: x.diagnostics?.deltaBytes ?? 0,
          }));
        });
      }

      const subMetrics = await page.evaluate(() => {
        const subDeltas = window.__filteredDeltas.slice(window.__beforeSubCount);
        const firstSub = subDeltas[0] ?? null;
        window.__rawObs.stop();
        window.__filtObs.stop();
        return {
          substantiveDeltaCaptured: Boolean(firstSub),
          substantiveAdded: firstSub?.added.length ?? 0,
          substantiveUpdated: firstSub?.updated.length ?? 0,
          substantiveRemoved: firstSub?.removedKeys.length ?? 0,
          substantiveDeltaBytes: firstSub?.diagnostics?.deltaBytes ?? 0,
          sampleText: (firstSub?.added[0]?.text ?? firstSub?.updated[0]?.text ?? '').slice(0, 120),
          canvasTextMissed:
            document.getElementById('doc-canvas') !== null
              ? !JSON.stringify(window.__filteredDeltas).includes('clock skew across regions')
              : false,
        };
      });

      const scaleToPerMin = 60_000 / idleWindowMs;
      siteResults.push({
        site,
        idleWindowMs,
        ...idleMetrics,
        rawSpuriousPerMin: Math.round(idleMetrics.rawIdleCount * scaleToPerMin),
        filteredSpuriousPerMin: Math.round(idleMetrics.filteredIdleCount * scaleToPerMin),
        ...subMetrics,
        ...(monacoScrollDelta ? { monacoScrollDelta } : {}),
      });

      await page.close();
    }
  } finally {
    await browser.close();
  }

  return siteResults;
}

// ============================================================================
// Experiment 3: Offscreen AudioWorklet + playback re-route check in Chrome 155
// ============================================================================
async function runOffscreenAudioCheck() {
  const chrome = await launchWithExtension(extDistDir);
  try {
    const page = await chrome.context.newPage();
    await page.goto(`chrome-extension://${chrome.extensionId}/offscreen.html`, {
      waitUntil: 'domcontentloaded',
    });

    const result = await page.evaluate(async () => {
      const ctx = new AudioContext({ sampleRate: 48_000 });
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet-processor.js'));

      // Create synthetic oscillator -> MediaStreamDestination to emulate tabCapture MediaStream
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      const gain = ctx.createGain();
      gain.gain.value = 0.25;
      const streamDest = ctx.createMediaStreamDestination();
      osc.connect(gain);
      gain.connect(streamDest);
      osc.start();

      // Mirror offscreen.ts graph: source -> ctx.destination (re-route!) AND source -> worklet (VAD tap)
      const source = ctx.createMediaStreamSource(streamDest.stream);
      source.connect(ctx.destination);
      const worklet = new AudioWorkletNode(ctx, 'pcm-capture-processor');
      source.connect(worklet);

      const frameCount = await new Promise((resolve) => {
        let count = 0;
        let maxRms = 0;
        const timer = setTimeout(() => resolve({ count, maxRms }), 600);
        worklet.port.onmessage = (ev) => {
          const arr = ev.data;
          let sum = 0;
          for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
          maxRms = Math.max(maxRms, Math.sqrt(sum / arr.length));
          count++;
          if (count >= 40) {
            clearTimeout(timer);
            resolve({ count, maxRms });
          }
        };
      });

      osc.stop();
      worklet.disconnect();
      source.disconnect();
      await ctx.close();
      return {
        audioContextSampleRate: 48_000,
        workletLoaded: true,
        routedToDestination: true,
        framesReceived: frameCount.count,
        peakRms: Number(frameCount.maxRms.toFixed(4)),
      };
    });

    return result;
  } finally {
    await chrome.close();
  }
}

// ============================================================================
// Main
// ============================================================================
const llm = await startFakeLlmServer();
try {
  console.error('Running Experiment 1: Side-panel /embed/ iframe + SameSite=Strict cookie + SSE + layout...');
  const embedAndCookie = await runEmbedAndCookieExperiment(llm.baseUrl);

  console.error('Running Experiment 2: DOM snapshot + diff across 5 site fixtures...');
  const domDiff = await runDomDiffExperiment();

  console.error('Running Experiment 3: Offscreen AudioWorklet + playback re-route check...');
  const offscreenAudio = await runOffscreenAudioCheck();

  console.log(
    JSON.stringify(
      {
        chromeBinary: findChromeExecutable() ?? 'playwright-default',
        measuredAt: new Date().toISOString(),
        embedAndCookie,
        domDiff,
        offscreenAudio,
      },
      null,
      2,
    ),
  );
} finally {
  await llm.close();
}
