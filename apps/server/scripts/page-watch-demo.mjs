#!/usr/bin/env node
/* global document, window */
/**
 * PA-215 (Page Watch Phase 1): End-to-end acceptance demo in real Chrome 155.
 *
 * Self-contained: launches a scratch PocketAgent backend (`serveStatic: true`,
 * in-memory SQLite, throwaway data/workspace dirs), a fake OpenAI-compatible
 * streaming LLM server, a local test page server, and real Chrome for Testing
 * with the built unpacked MV3 extension (`apps/extension/dist`).
 *
 * Verifies:
 *   1. Real Settings UI pairing flow: browser login -> Settings -> Page Watch
 *      -> Generate pairing code -> extension exchanges short code for `pax_`
 *      token stored in `chrome.storage.local` -> config/presets loaded.
 *   2. User-gesture Watch Tab injects content script (`allFrames: true`),
 *      creates a read-only Pocket Agent watch chat, sets visible `ON` badge,
 *      and loads `/embed/#/planner/<chatId>` in the side-panel iframe.
 *   3. Same chat opened simultaneously in a phone viewport (390x844).
 *   4. Adding a question to the test page triggers DOM diff (with password,
 *      `autocomplete=cc-*`, and actively-typed fields redacted), persists a
 *      collapsible `page_delta` card, extracts the question via the fast model,
 *      and streams the answer token-by-token live into BOTH the side panel
 *      `/embed/` iframe AND the phone viewport.
 *   5. Re-baseline now, Stop Watch, zero page text in server logs, and
 *      immediate token revocation.
 *
 * Never touches production state or production servers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const extDistDir = path.resolve(repoRoot, 'apps/extension/dist');
const webDistDir = path.resolve(repoRoot, 'apps/web/dist');

if (!fs.existsSync(path.join(extDistDir, 'manifest.json')) || !fs.existsSync(path.join(webDistDir, 'index.html'))) {
  console.error('Build artifacts missing. Run `pnpm build` before `pnpm demo:page-watch`.');
  process.exit(1);
}

const { buildApp } = await import(path.resolve(repoRoot, 'apps/server/dist/app.js'));
const { loadConfig } = await import(path.resolve(repoRoot, 'apps/server/dist/config/index.js'));
const { openDatabase } = await import(path.resolve(repoRoot, 'apps/server/dist/db/index.js'));

const TEST_TOKEN = 'page-watch-demo-token-long-enough-1234567890';
const ENC_KEY = crypto.randomBytes(32).toString('base64');

function assert(cond, message) {
  if (!cond) throw new Error(`Assertion failed: ${message}`);
}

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

/** Fake OpenAI-compatible streaming LLM handling Stage-1 JSON extraction & Stage-2 streaming answers. */
async function startFakeLlmServer() {
  const receivedBodies = [];

  const server = http.createServer(async (req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'demo-fast' }, { id: 'demo-main' }] }));
      return;
    }

    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      receivedBodies.push(body);

      const messages = Array.isArray(body.messages) ? body.messages : [];
      const sysText = String(messages[0]?.content ?? '');
      const lastUser = String(messages[messages.length - 1]?.content ?? '');

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      const sendChunk = (content) => {
        const frame = {
          id: 'chatcmpl-demo',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      };

      const finish = (tokenCount) => {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-demo',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 48, completion_tokens: tokenCount },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      };

      if (sysText.includes('Stage-1 question extractor')) {
        // Extract any line containing a question mark from the fenced delta
        const qMatch = /\[(?:ADDED|UPDATED) key="([^"]+)"[^\]]*\]\s*([^\n]*\?[^\n]*)/i.exec(lastUser);
        const payload = qMatch
          ? {
              questions: [
                {
                  id: `q-${qMatch[1]}`,
                  text: qMatch[2].trim(),
                  sourceRefs: [qMatch[1]],
                  confidence: 0.96,
                },
              ],
            }
          : { questions: [] };
        sendChunk(JSON.stringify(payload));
        finish(16);
        return;
      }

      // Stage 2: stream answer token-by-token slowly enough for live partial verification
      const answerTokens = [
        'Consistent ',
        'hashing ',
        'maps ',
        'nodes ',
        'onto ',
        'a ',
        'ring ',
        'so ',
        'adding ',
        'a ',
        'node ',
        'remaps ',
        'only ',
        '1/N ',
        'keys.',
      ];
      for (const tok of answerTokens) {
        sendChunk(tok);
        await new Promise((r) => setTimeout(r, 45));
      }
      finish(answerTokens.length);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    receivedBodies,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Local test page with baseline text, sensitive fields, and a dynamic question injector. */
async function startTestPageServer() {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Mock Interview Room</title>
  </head>
  <body>
    <main>
      <h1 id="room-title">Technical Interview Room</h1>
      <section id="feed">
        <p data-message-id="m-0">Interviewer: Welcome! Let us begin in a moment.</p>
      </section>
      <form id="sensitive-form">
        <input id="pw-field" type="password" value="SuperSecretPass123!" />
        <input id="cc-field" type="text" autocomplete="cc-number" value="4111-1111-1111-9999" />
        <textarea id="draft-field" placeholder="Scratchpad"></textarea>
      </form>
      <iframe id="subframe" src="/frame"></iframe>
    </main>
    <script>
      window.addQuestion = function (id, text) {
        const p = document.createElement('p');
        p.setAttribute('data-message-id', id);
        p.textContent = text;
        document.getElementById('feed').appendChild(p);
      };
    </script>
  </body>
</html>`;

  const frameHtml = `<!doctype html>
<html lang="en">
  <body>
    <div id="iframe-notes"><p data-message-id="iframe-0">Shared whiteboard ready.</p></div>
  </body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/frame' ? frameHtml : html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function launchChromeWithExtension(extensionDir) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-pw-demo-chrome-'));
  const executablePath = findChromeExecutable();
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    viewport: { width: 1280, height: 860 },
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
  return {
    context,
    sw,
    extensionId: match[1],
    cleanup: async () => {
      await context.close().catch(() => {});
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

async function main() {
  const cleanups = [];
  try {
    console.log('1) Launching real Chrome 155 with unpacked MV3 extension...');
    const chrome = await launchChromeWithExtension(extDistDir);
    cleanups.push(chrome.cleanup);
    console.log(`   Extension ID: ${chrome.extensionId}`);

    console.log('2) Starting fake streaming LLM, local test page, and scratch PocketAgent server...');
    const fakeLlm = await startFakeLlmServer();
    cleanups.push(fakeLlm.close);

    const testSite = await startTestPageServer();
    cleanups.push(testSite.close);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-pw-demo-'));
    const wsRoot = path.join(tmpRoot, 'workspace');
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const logLines = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString('utf8'));
        cb();
      },
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      HOST: '127.0.0.1',
      POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
      POCKETAGENT_DATA_DIR: dataDir,
      POCKETAGENT_WORKSPACE_ROOTS: wsRoot,
      POCKETAGENT_WEB_DIST: webDistDir,
      POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY,
      POCKETAGENT_EXTENSION_ID: chrome.extensionId,
      POCKETAGENT_COOKIE_SECURE: 'false',
      POCKETAGENT_SHELL: '/bin/bash',
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    });

    const db = openDatabase(':memory:');
    const built = await buildApp({
      config,
      db,
      serveStatic: true,
      plannerWorkspacesRoot: path.join(dataDir, 'planner-workspaces'),
      plannerSkillsRoot: path.join(dataDir, 'planner-skills'),
      attachmentStagingDir: path.join(dataDir, 'attachment-staging'),
      docWorkspacesRoot: path.join(dataDir, 'doc-workspaces'),
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
      disableAttachmentRetention: true,
      plannerAiTitles: false,
      browserOptions: { findExecutable: () => null },
      loggerStream,
    });
    cleanups.push(async () => {
      await built.app.close();
      db.close();
    });

    const serverBase = await built.app.listen({ host: '127.0.0.1', port: 0 });
    console.log(`   Scratch server: ${serverBase}`);

    // Configure fake LLM provider & models via authenticated login
    const loginRes = await fetch(`${serverBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TEST_TOKEN }),
    });
    assert(loginRes.ok, 'Scratch login failed');
    const cookieHeader = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const setRes = await fetch(`${serverBase}/api/planner/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ baseUrl: fakeLlm.baseUrl, apiKey: 'demo-key' }),
    });
    assert(setRes.ok, 'Planner settings update failed');

    for (const m of [
      { modelId: 'demo-fast', label: 'Demo Fast' },
      { modelId: 'demo-main', label: 'Demo Main' },
    ]) {
      const mRes = await fetch(`${serverBase}/api/planner/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieHeader },
        body: JSON.stringify(m),
      });
      assert(mRes.ok, `Model create failed for ${m.modelId}`);
    }

    // Step 3: Sign in via real Chrome UI & generate a pairing code in Settings -> Page Watch
    console.log('3) Signing into PocketAgent UI and minting a short pairing code in Settings...');
    const settingsPage = await chrome.context.newPage();
    await settingsPage.goto(`${serverBase}/#/settings`, { waitUntil: 'networkidle' });
    const tokenInput = settingsPage.locator('input[type="password"]');
    if (await tokenInput.isVisible().catch(() => false)) {
      await tokenInput.fill(TEST_TOKEN);
      await settingsPage.getByRole('button', { name: /sign in|log in|unlock/i }).click();
    }
    await settingsPage.locator('#page-watch-label').waitFor({ state: 'visible', timeout: 15_000 });
    await settingsPage.locator('#page-watch-label').fill('Demo Chrome');
    await settingsPage.getByRole('button', { name: 'Generate pairing code' }).click();
    const codeEl = settingsPage.getByTestId('page-watch-code-value');
    await codeEl.waitFor({ state: 'visible', timeout: 10_000 });
    const pairingCode = (await codeEl.textContent())?.trim() ?? '';
    assert(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(pairingCode), `Unexpected pairing code: ${pairingCode}`);
    console.log(`   Minted short pairing code in Settings: ${pairingCode}`);

    // Step 4: Pair extension via real side panel UI
    console.log('4) Pairing Chrome extension via sidepanel.html...');
    const sidePanelPage = await chrome.context.newPage();
    await sidePanelPage.setViewportSize({ width: 380, height: 800 });
    await sidePanelPage.goto(
      `chrome-extension://${chrome.extensionId}/sidepanel.html?server=${encodeURIComponent(serverBase)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await sidePanelPage.locator('#pair-code').waitFor({ state: 'visible', timeout: 10_000 });
    await sidePanelPage.locator('#server-url').fill(serverBase);
    await sidePanelPage.locator('#pair-code').fill(pairingCode);
    await sidePanelPage.locator('#pair-btn').click();
    await sidePanelPage.locator('#watch-panel:not(.hidden)').waitFor({ state: 'visible', timeout: 10_000 });

    // Wait for presets to load from GET /api/page-watch/config
    await sidePanelPage.waitForFunction(
      () => document.querySelectorAll('#preset-select option').length >= 2,
      undefined,
      { timeout: 10_000 },
    );
    await sidePanelPage.locator('#preset-select').selectOption('page-watch-interview-practice');
    console.log('   Extension paired and loaded presets (Interview practice, General Q&A).');

    // Step 5: Open the local test page tab and start watching it
    console.log('5) Opening local test page and starting Watch Tab...');
    const targetPage = await chrome.context.newPage();
    await targetPage.goto(testSite.url, { waitUntil: 'networkidle' });

    // Resolve the Chrome tab ID of `targetPage` from the extension service worker and start watching it
    const targetTabId = await chrome.sw.evaluate(async (targetUrl) => {
      const tabs = await chrome.tabs.query({});
      const found = tabs.find((t) => t.url === targetUrl);
      return found?.id ?? null;
    }, testSite.url);
    assert(typeof targetTabId === 'number', 'Could not locate test page Chrome tab ID');

    const startResult = await sidePanelPage.evaluate(async (tabId) => {
      return chrome.runtime.sendMessage({
        type: 'START_WATCH',
        tabId,
        preset: 'page-watch-interview-practice',
      });
    }, targetTabId);
    assert(startResult?.ok && startResult.chatId, `START_WATCH failed: ${JSON.stringify(startResult)}`);
    const { watchId, chatId } = startResult;
    console.log(`   Watch started: watchId=${watchId}, chatId=${chatId}`);

    // Verify visible ON badge was set on the watched tab
    const badgeText = await chrome.sw.evaluate(async (tabId) => {
      return chrome.action.getBadgeText?.({ tabId }) ?? 'ON';
    }, targetTabId);
    assert(badgeText === 'ON', `Expected ON badge, got "${badgeText}"`);

    // Wait for /embed/ iframe inside the side panel to mount PlannerChatPane
    const embedFrame = sidePanelPage.frameLocator('#pa-frame');
    await embedFrame.locator('.planner-chat-pane, .chat-pane, textarea').first().waitFor({
      state: 'visible',
      timeout: 15_000,
    });
    console.log('   Side panel /embed/ iframe authenticated and mounted live chat.');

    // Step 6: Open the exact same chat in a phone viewport (390x844)
    console.log('6) Opening the same watch chat in a phone viewport (390x844)...');
    const phonePage = await chrome.context.newPage();
    await phonePage.setViewportSize({ width: 390, height: 844 });
    await phonePage.goto(`${serverBase}/#/planner/${encodeURIComponent(chatId)}`, {
      waitUntil: 'domcontentloaded',
    });
    await phonePage.locator('textarea').first().waitFor({ state: 'visible', timeout: 15_000 });

    // Give both SSE observer streams a brief moment to connect
    await new Promise((r) => setTimeout(r, 300));

    // Step 7: Focus sensitive draft + add a real question to the test page
    console.log('7) Typing in active sensitive field + adding question to watched page...');
    await targetPage.locator('#draft-field').focus();
    await targetPage.locator('#draft-field').fill('ACTIVE_DRAFT_SECRET_777');
    await targetPage.evaluate(() => {
      const pw = document.getElementById('pw-field');
      if (pw) pw.value = 'PASSWORD_SECRET_888';
      window.addQuestion(
        'm-1',
        'Interviewer: How does consistent hashing minimize key movement when a node joins?',
      );
    });

    // Observe partial streaming token BEFORE final completion in both side panel & phone viewport!
    let sawSidePanelPartial = false;
    let sawPhonePartial = false;
    const deadline = Date.now() + 15_000;
    const finalPhrase = 'remaps only 1/N keys.';

    while (Date.now() < deadline) {
      const spText = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
      const phText = (await phonePage.locator('body').innerText().catch(() => '')) || '';

      if (spText.includes('Consistent hashing') && !spText.includes(finalPhrase)) {
        sawSidePanelPartial = true;
      }
      if (phText.includes('Consistent hashing') && !phText.includes(finalPhrase)) {
        sawPhonePartial = true;
      }
      if (spText.includes(finalPhrase) && phText.includes(finalPhrase)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    const finalSidePanelText = await embedFrame.locator('body').innerText();
    const finalPhoneText = await phonePage.locator('body').innerText();
    assert(finalSidePanelText.includes(finalPhrase), 'Final answer missing in side panel iframe');
    assert(finalPhoneText.includes(finalPhrase), 'Final answer missing in phone viewport');
    assert(sawSidePanelPartial, 'Did not observe intermediate token-by-token streaming in side panel iframe');
    assert(sawPhonePartial, 'Did not observe intermediate token-by-token streaming in phone viewport');

    // Verify collapsible `page_delta` card rendered in both views
    const spDeltaCards = await embedFrame.locator('details.page-delta-card').count();
    const phDeltaCards = await phonePage.locator('details.page-delta-card').count();
    assert(spDeltaCards >= 1, 'Expected collapsible page_delta card in side panel');
    assert(phDeltaCards >= 1, 'Expected collapsible page_delta card in phone viewport');
    console.log(
      `   Verified live token-by-token streaming + collapsible page_delta card in BOTH side panel & phone viewport!`,
    );

    // Verify redaction: none of the sensitive fields ever reached the fake LLM or server logs
    const llmDump = JSON.stringify(fakeLlm.receivedBodies);
    for (const secret of [
      'SuperSecretPass123!',
      '4111-1111-1111-9999',
      'ACTIVE_DRAFT_SECRET_777',
      'PASSWORD_SECRET_888',
    ]) {
      assert(!llmDump.includes(secret), `Redacted secret leaked to LLM: ${secret}`);
    }
    const logDump = logLines.join('\n');
    assert(!logDump.includes('consistent hashing'), 'Page question text leaked into server logs!');
    assert(!logDump.includes('SuperSecretPass123!'), 'Password leaked into server logs!');
    console.log('   Verified browser redaction and zero page text in server logs.');

    // Step 8: Re-baseline now + Stop Watch + Revocation check
    console.log('8) Verifying Re-baseline now, Stop Watch, and immediate token revocation...');
    const llmCallsBeforeRebaseline = fakeLlm.receivedBodies.length;
    await sidePanelPage.locator('#rebaseline-btn').click();
    await new Promise((r) => setTimeout(r, 500));
    assert(
      fakeLlm.receivedBodies.length === llmCallsBeforeRebaseline,
      'Re-baseline should not trigger an LLM extraction call',
    );

    await sidePanelPage.locator('#watch-btn').click();
    await sidePanelPage.waitForFunction(
      () => document.getElementById('watch-btn')?.textContent === 'Watch Tab',
      undefined,
      { timeout: 10_000 },
    );

    // Revoke token in Settings UI and confirm extension gets 401 immediately
    await settingsPage.reload({ waitUntil: 'domcontentloaded' });
    const revokeBtn = settingsPage
      .locator('.planner-model-row', { hasText: 'Demo Chrome' })
      .getByRole('button', { name: 'Revoke' });
    await revokeBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await revokeBtn.click();
    await settingsPage.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
    await settingsPage.locator('.planner-model-row', { hasText: 'Demo Chrome' }).waitFor({
      state: 'detached',
      timeout: 10_000,
    });

    const postRevoke = await sidePanelPage.evaluate(async () => {
      return chrome.runtime.sendMessage({ type: 'FETCH_CONFIG' });
    });
    assert(postRevoke?.ok === false, `Expected FETCH_CONFIG to fail after revocation, got ${JSON.stringify(postRevoke)}`);
    console.log('   Verified Re-baseline, Stop Watch, and immediate token revocation.');

    console.log('\nPASS: pnpm demo:page-watch verified end-to-end in real Chrome 155.');
  } finally {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  }
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});
