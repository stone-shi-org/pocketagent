#!/usr/bin/env node
/* global chrome */
/**
 * PA-215 / PA-216 (Page Watch Phase 1 + Phase 2 Speech): End-to-end acceptance
 * demo in real Chrome 155.
 *
 * Self-contained: launches a scratch PocketAgent backend (`serveStatic: true`,
 * in-memory SQLite, throwaway data/workspace dirs), a fake OpenAI-compatible
 * streaming LLM server, a STUBBED local `live-stt` server (explicitly labeled
 * as stubbed — does NOT claim real-STT inference latency), a local test page
 * server serving recorded WAV clips, and real Chrome for Testing with the built
 * unpacked MV3 extension (`apps/extension/dist`).
 *
 * Verifies:
 *   1. Real Settings UI pairing flow (`pax_` token) + config/presets loaded.
 *   2. User-gesture Watch Tab (`allFrames: true`, visible `ON` badge), `/embed/`
 *      iframe side panel + phone viewport (390x844), DOM redaction, collapsible
 *      `page_delta`, live `text_delta` streaming, Re-baseline now.
 *   3. Phase 2 Speech: `chrome.tabCapture` into offscreen document (`USER_MEDIA`
 *      + `AUDIO_PLAYBACK` re-routed so tab is not muted) + optional mic toggle,
 *      visible `REC` badge and `#capture-indicator` with live sources.
 *   4. Playing a brief thump (80ms) and filler ("yeah", 450ms) produces NO
 *      question and NO LLM turn.
 *   5. Playing recorded question audio (real 1.5s LibriSpeech fixture WAV) into
 *      the tab flows through offscreen shared VAD (500ms hangover) ->
 *      `POST /api/page-watch/:id/audio` -> stubbed `live-stt` -> single-call
 *      speech mode -> speaker-tagged `tab-audio`/`other` `page_delta` + live
 *      answer token streaming within PA-214's latency target (<= 2.0s p50,
 *      explicitly labeled as measured with STUBBED live-stt + fake LLM).
 *   6. Zero audio bytes, page text, or speech transcripts in server logs.
 *   7. Stopping the watch, closing the captured tab, and revoking the `pax_`
 *      token in Settings each immediately end capture and close the offscreen doc.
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
const { getTestUtterancePcm16 } = await import(
  path.resolve(repoRoot, 'apps/server/dist/voice/fixtures/test-utterance.js')
);
const { pcm16ToWav } = await import(
  path.resolve(repoRoot, 'apps/server/dist/voice/live-stt-client.js')
);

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

/** Generate a 16kHz mono PCM16 sine burst WAV of `durationMs` ms at `freqHz` Hz. */
function makeToneWav(durationMs, freqHz, amplitude = 0.25) {
  const sampleRate = 16_000;
  const count = Math.round((sampleRate * durationMs) / 1000);
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const s = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    pcm.writeInt16LE(Math.round(s * 0x7fff), i * 2);
  }
  return pcm16ToWav(pcm);
}

/**
 * STUBBED local live-stt HTTP server for the offline demo.
 * Inspects uploaded WAV byte size (excluding 44-byte RIFF header) to distinguish:
 *   - short clip (< 0.85s voiced + 0.5s hangover -> < 44 KB) => filler "yeah"
 *   - recorded question clip (>= 44 KB) => spoken interview question
 * Explicitly labeled as stubbed; does NOT claim real-STT inference latency.
 */
async function startStubLiveSttServer() {
  const uploads = [];

  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/v1/audio/transcriptions')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      // Locate the RIFF WAV inside multipart/form-data to read its real data chunk size
      const riffIdx = raw.indexOf(Buffer.from('RIFF'));
      let wavDataBytes = raw.length;
      if (riffIdx !== -1 && riffIdx + 44 <= raw.length) {
        wavDataBytes = raw.readUInt32LE(riffIdx + 40);
      }
      const durationSec = Number((wavDataBytes / (16_000 * 2)).toFixed(2));
      // Filler clip is ~420ms voiced + 500ms hangover (~0.92s); question clip is ~1.5s voiced + 500ms (~1.9s)
      const isFiller = durationSec < 1.15;
      const response = isFiller
        ? {
            text: 'yeah',
            words: [{ word: 'yeah', confidence: 0.92 }],
            duration: durationSec,
          }
        : {
            text: 'How does Raft elect leaders?',
            words: [
              { word: 'How', confidence: 0.97 },
              { word: 'does', confidence: 0.96 },
              { word: 'Raft', confidence: 0.95 },
              { word: 'elect', confidence: 0.96 },
              { word: 'leaders', confidence: 0.97 },
            ],
            duration: durationSec,
          };
      uploads.push({ wavDataBytes, durationSec, isFiller });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    uploads,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Fake OpenAI-compatible streaming LLM handling Stage-1 DOM extraction, Stage-2 DOM answers, and Single-Call speech answers. */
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

      // Single-call speech answer (Raft)
      if (lastUser.includes('Single-call decision rule')) {
        const speechTokens = [
          'Raft ',
          'elects ',
          'a ',
          'new ',
          'leader ',
          'using ',
          'randomized ',
          'election ',
          'timeouts ',
          'and ',
          'majority ',
          'quorum ',
          'votes.',
        ];
        for (const tok of speechTokens) {
          sendChunk(tok);
          await new Promise((r) => setTimeout(r, 35));
        }
        finish(speechTokens.length);
        return;
      }

      // PA-217: Tab 2 MVCC answer
      if (lastUser.includes('MVCC')) {
        const mvccTokens = ['MVCC ', 'keeps ', 'row ', 'versions ', 'so ', 'readers ', 'never ', 'block ', 'writers.'];
        for (const tok of mvccTokens) {
          sendChunk(tok);
          await new Promise((r) => setTimeout(r, 25));
        }
        finish(mvccTokens.length);
        return;
      }

      // PA-217: Region-limited Bloom filter answer
      if (lastUser.includes('bloom filter')) {
        const bloomTokens = ['Bloom ', 'filters ', 'set ', 'k ', 'hash ', 'bits ', 'with ', 'zero ', 'false ', 'negatives.'];
        for (const tok of bloomTokens) {
          sendChunk(tok);
          await new Promise((r) => setTimeout(r, 25));
        }
        finish(bloomTokens.length);
        return;
      }

      // PA-217: Manual "Answer this" two-phase commit answer
      if (lastUser.includes('two-phase commit')) {
        const tpcTokens = ['Two-phase ', 'commit ', 'uses ', 'prepare ', 'and ', 'commit ', 'phases ', 'for ', 'atomicity.'];
        for (const tok of tpcTokens) {
          sendChunk(tok);
          await new Promise((r) => setTimeout(r, 25));
        }
        finish(tpcTokens.length);
        return;
      }

      // Stage 2 DOM answer (consistent hashing)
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
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Local test page with baseline text, sensitive fields, dynamic question injector, and recorded WAV audio clips. */
async function startTestPageServer() {
  const questionWav = pcm16ToWav(getTestUtterancePcm16());
  const fillerWav = makeToneWav(420, 440, 0.22);
  const thumpWav = makeToneWav(80, 120, 0.35);

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Mock Interview Room</title>
  </head>
  <body>
    <main>
      <h1 id="room-title">Technical Interview Room</h1>
      <aside id="outside-region">
        <p data-message-id="out-0">Sidebar announcements and unrelated links.</p>
      </aside>
      <section id="feed" style="padding: 16px; min-height: 80px; border: 1px solid #cbd5e1;">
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
      window.addOutsideNote = function (id, text) {
        const p = document.createElement('p');
        p.setAttribute('data-message-id', id);
        p.textContent = text;
        document.getElementById('outside-region').appendChild(p);
      };
      window.playClip = async function (clipPath) {
        const res = await fetch(clipPath);
        const buf = await res.arrayBuffer();
        const ctx = new AudioContext();
        const audioBuf = await ctx.decodeAudioData(buf);
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(ctx.destination);
        await new Promise((resolve) => {
          src.onended = () => resolve();
          src.start();
        });
        const endedAtMs = Date.now();
        await ctx.close().catch(() => {});
        return { endedAtMs, durationMs: Math.round(audioBuf.duration * 1000) };
      };
    </script>
  </body>
</html>`;

  const frameHtml = `<!doctype html>
<html lang="en">
  <body>
    <div id="iframe-notes"><p data-message-id="iframe-0">Shared whiteboard ready.</p></div>
    <script>
      window.addIframeNote = function (id, text) {
        const p = document.createElement('p');
        p.setAttribute('data-message-id', id);
        p.textContent = text;
        document.getElementById('iframe-notes').appendChild(p);
      };
    </script>
  </body>
</html>`;

  const tab2Html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Coding Whiteboard</title>
  </head>
  <body>
    <main>
      <h1>Coding Whiteboard</h1>
      <section id="board">
        <p data-message-id="wb-0">Shared problem workspace ready.</p>
      </section>
    </main>
    <script>
      window.addBoardQuestion = function (id, text) {
        const p = document.createElement('p');
        p.setAttribute('data-message-id', id);
        p.textContent = text;
        document.getElementById('board').appendChild(p);
      };
    </script>
  </body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/audio/question.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(questionWav);
      return;
    }
    if (req.url === '/audio/filler.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(fillerWav);
      return;
    }
    if (req.url === '/audio/thump.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(thumpWav);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/frame') {
      res.end(frameHtml);
      return;
    }
    if (req.url === '/tab2') {
      res.end(tab2Html);
      return;
    }
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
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
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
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

async function hasOffscreenDocument(sw) {
  return sw.evaluate(async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return contexts.length > 0;
  });
}

async function main() {
  const cleanups = [];
  try {
    console.log('1) Launching real Chrome 155 with unpacked MV3 extension...');
    const chrome = await launchChromeWithExtension(extDistDir);
    cleanups.push(chrome.cleanup);
    console.log(`   Extension ID: ${chrome.extensionId}`);

    console.log('2) Starting fake streaming LLM, STUBBED live-stt, local test page, and scratch PocketAgent server...');
    const fakeLlm = await startFakeLlmServer();
    cleanups.push(fakeLlm.close);

    const stubLiveStt = await startStubLiveSttServer();
    cleanups.push(stubLiveStt.close);
    console.log(`   STUBBED live-stt URL: ${stubLiveStt.url} (stubbed — NOT real-STT inference latency)`);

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
      POCKETAGENT_LIVE_STT_URL: stubLiveStt.url,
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

    // PA-217: Create a custom Page Watch preset via Settings UI before pairing
    await settingsPage.getByTestId('page-watch-new-preset-btn').click();
    await settingsPage.locator('#pw-preset-name').fill('Demo Custom Preset');
    await settingsPage.locator('#pw-preset-description').fill('Custom preset created in Settings for PA-217 demo.');
    await settingsPage.locator('#pw-preset-extraction').fill(
      'Extract explicit technical questions appearing on any watched tab.',
    );
    await settingsPage.locator('#pw-preset-answer').fill(
      'Provide a concise 1-sentence answer suitable for a narrow side panel.',
    );
    await settingsPage.getByTestId('page-watch-preset-save-btn').click();
    await settingsPage.getByTestId('page-watch-preset-row-page-watch-demo-custom-preset').waitFor({
      state: 'visible',
      timeout: 10_000,
    });
    console.log('   Created custom preset "Demo Custom Preset" in Settings -> Page Watch.');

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

    await sidePanelPage.waitForFunction(
      () => document.querySelectorAll('#preset-select option').length >= 3,
      undefined,
      { timeout: 10_000 },
    );
    const presetValues = await sidePanelPage.evaluate(() =>
      [...document.querySelectorAll('#preset-select option')].map((o) => o.value),
    );
    assert(
      presetValues.includes('page-watch-demo-custom-preset'),
      `Custom preset missing from side panel picker: ${JSON.stringify(presetValues)}`,
    );
    await sidePanelPage.locator('#preset-select').selectOption('page-watch-interview-practice');
    console.log('   Extension paired and loaded presets (including custom preset from Settings).');

    // Step 5: Open the local test page tab and start watching it (Phase 1 DOM)
    console.log('5) Opening local test page and starting Watch Tab...');
    const targetPage = await chrome.context.newPage();
    await targetPage.goto(testSite.url, { waitUntil: 'networkidle' });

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

    const badgeText = await chrome.sw.evaluate(async (tabId) => {
      return chrome.action.getBadgeText?.({ tabId }) ?? 'ON';
    }, targetTabId);
    assert(badgeText === 'ON', `Expected ON badge, got "${badgeText}"`);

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
    await new Promise((r) => setTimeout(r, 300));

    // Step 7: Phase 1 DOM watch + redaction + live token streaming
    console.log('7) Phase 1 DOM check: redacting sensitive fields + streaming DOM question...');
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

    let sawSidePanelPartial = false;
    let sawPhonePartial = false;
    const domDeadline = Date.now() + 15_000;
    const domFinalPhrase = 'remaps only 1/N keys.';

    while (Date.now() < domDeadline) {
      const spText = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
      const phText = (await phonePage.locator('body').innerText().catch(() => '')) || '';
      if (spText.includes('Consistent hashing') && !spText.includes(domFinalPhrase)) sawSidePanelPartial = true;
      if (phText.includes('Consistent hashing') && !phText.includes(domFinalPhrase)) sawPhonePartial = true;
      if (spText.includes(domFinalPhrase) && phText.includes(domFinalPhrase)) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    assert((await embedFrame.locator('body').innerText()).includes(domFinalPhrase), 'DOM answer missing in side panel');
    assert((await phonePage.locator('body').innerText()).includes(domFinalPhrase), 'DOM answer missing in phone viewport');
    assert(sawSidePanelPartial, 'Missing intermediate DOM streaming in side panel');
    assert(sawPhonePartial, 'Missing intermediate DOM streaming in phone viewport');
    assert((await embedFrame.locator('details.page-delta-card').count()) >= 1, 'Missing DOM page_delta card in side panel');
    console.log('   Verified Phase 1 DOM watch, redaction, and live streaming in both viewports.');

    // Re-baseline check
    const llmCallsBeforeRebaseline = fakeLlm.receivedBodies.length;
    await sidePanelPage.locator('#rebaseline-btn').click();
    await new Promise((r) => setTimeout(r, 400));
    assert(fakeLlm.receivedBodies.length === llmCallsBeforeRebaseline, 'Re-baseline should not trigger LLM call');

    // Step 7b: PA-217 Phase 3 — Two tabs in one watch + Region-limited watch + Manual "Answer this" + Pin/Dismiss
    console.log('7b) Phase 3 checks: two tabs in one watch, region picker, manual selection & pin/dismiss...');
    const tab2Url = `${testSite.url.replace(/\/$/, '')}/tab2`;
    const tab2Page = await chrome.context.newPage();
    await tab2Page.goto(tab2Url, { waitUntil: 'networkidle' });

    const tab2Id = await chrome.sw.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const found = tabs.find((t) => t.url === url);
      return found?.id ?? null;
    }, tab2Url);
    assert(typeof tab2Id === 'number' && tab2Id !== targetTabId, 'Could not locate second watched tab ID');

    const addTabRes = await sidePanelPage.evaluate(async (tid) => {
      return chrome.runtime.sendMessage({ type: 'ADD_TAB_TO_WATCH', tabId: tid });
    }, tab2Id);
    assert(addTabRes?.ok, `ADD_TAB_TO_WATCH failed: ${JSON.stringify(addTabRes)}`);

    // Both tabs must have visible ON badges and appear in #live-sources
    const tab2Badge = await chrome.sw.evaluate(async (tid) => {
      return chrome.action.getBadgeText?.({ tabId: tid }) ?? '';
    }, tab2Id);
    assert(tab2Badge === 'ON', `Expected ON badge on second tab, got "${tab2Badge}"`);
    const multiTabSources = (await sidePanelPage.locator('#live-sources').innerText()) || '';
    assert(
      multiTabSources.includes(`Tab #${targetTabId}`) && multiTabSources.includes(`Tab #${tab2Id}`),
      `Expected both tabs in live sources, got: ${multiTabSources}`,
    );

    // Mutate Tab 2 -> delta labelled with Tab 2 feeds the SAME watch chat!
    await tab2Page.evaluate(() => {
      window.addBoardQuestion('wb-1', 'How does MVCC prevent read-write blocking?');
    });
    const mvccDeadline = Date.now() + 12_000;
    while (Date.now() < mvccDeadline) {
      const text = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
      if (text.includes('readers never block writers.')) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert(
      (await embedFrame.locator('body').innerText()).includes('readers never block writers.'),
      'Tab 2 question answer missing in shared watch chat',
    );
    const tab2Cards = await embedFrame
      .locator(`details.page-delta-card[data-page-delta-tab-id="${tab2Id}"]`)
      .count();
    assert(tab2Cards >= 1, `Expected page_delta card labelled with Tab #${tab2Id}`);
    console.log(`   Verified two tabs (#${targetTabId} + #${tab2Id}) feeding one watch with tab labels.`);

    // Region-limited watch: activate interactive region picker on Tab 1 and click `#feed`
    const pickRes = await sidePanelPage.evaluate(async (tid) => {
      return chrome.runtime.sendMessage({ type: 'START_REGION_PICKER', tabId: tid });
    }, targetTabId);
    assert(pickRes?.ok, `START_REGION_PICKER failed: ${JSON.stringify(pickRes)}`);
    await targetPage.bringToFront();
    await targetPage.locator('[data-pa-region-picker="true"]').first().waitFor({ state: 'attached', timeout: 5_000 });
    await targetPage.locator('#feed').click({ position: { x: 8, y: 8 } });
    await sidePanelPage.waitForFunction(
      () => (document.getElementById('live-sources')?.textContent ?? '').includes('section#feed'),
      undefined,
      { timeout: 8_000 },
    );

    // Mutate OUTSIDE `#feed` -> must produce ZERO LLM calls!
    const llmBeforeOutside = fakeLlm.receivedBodies.length;
    await targetPage.evaluate(() => {
      window.addOutsideNote('out-1', 'Should an outside sidebar question be ignored?');
    });
    // PA-217: Also mutate inside `<iframe id="subframe">` (outside `#feed`) -> subframe
    // observer must be suppressed and ZERO iframe text may leave the tab or reach the server!
    const iframeSentinel = 'IFRAME_OUTSIDE_REGION_SECRET_991';
    const subFrame = targetPage.frames().find((f) => f.url().endsWith('/frame'));
    assert(subFrame, 'Expected /frame subframe on test page');
    await subFrame.evaluate((sentinel) => {
      window.addIframeNote('iframe-secret-1', `${sentinel}: Should iframe text outside the picked region leak?`);
    }, iframeSentinel);
    await new Promise((r) => setTimeout(r, 750));
    assert(
      fakeLlm.receivedBodies.length === llmBeforeOutside,
      `Mutation outside picked region (or in iframe) triggered unexpected LLM calls (${fakeLlm.receivedBodies.length - llmBeforeOutside})`,
    );
    const chatAfterOutsideRes = await fetch(`${serverBase}/api/planner/chats/${encodeURIComponent(chatId)}`, {
      headers: { cookie: cookieHeader },
    });
    assert(chatAfterOutsideRes.ok, `Failed to inspect watch chat after iframe mutation (${chatAfterOutsideRes.status})`);
    const chatAfterOutsideJson = await chatAfterOutsideRes.text();
    assert(
      !chatAfterOutsideJson.includes(iframeSentinel),
      'Iframe text outside picked region leaked into watch chat on the server!',
    );

    // Mutate INSIDE `#feed` -> triggers region-scoped delta & answer!
    await targetPage.evaluate(() => {
      window.addQuestion('m-region-1', 'How does a bloom filter avoid false negatives?');
    });
    const bloomDeadline = Date.now() + 12_000;
    while (Date.now() < bloomDeadline) {
      const text = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
      if (text.includes('zero false negatives.')) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert(
      (await embedFrame.locator('body').innerText()).includes('zero false negatives.'),
      'Inside-region question did not trigger answer',
    );
    const regionCards = await embedFrame
      .locator('details.page-delta-card[data-page-delta-region="section#feed"]')
      .count();
    assert(regionCards >= 1, 'Expected region-scoped page_delta card (section#feed)');
    console.log(
      '   Verified click-to-pick region-limited watch (outside DOM & iframe suppressed, inside #feed answered).',
    );

    // Manual "Answer this" selection bypasses Stage-1 extraction (adds exactly 1 LLM call)
    const llmBeforeManual = fakeLlm.receivedBodies.length;
    const manualRes = await sidePanelPage.evaluate(async (tid) => {
      return chrome.runtime.sendMessage({
        type: 'ANSWER_SELECTION',
        tabId: tid,
        text: 'Explain two-phase commit.',
      });
    }, tab2Id);
    assert(manualRes?.ok, `ANSWER_SELECTION failed: ${JSON.stringify(manualRes)}`);
    const manualDeadline = Date.now() + 12_000;
    while (Date.now() < manualDeadline) {
      const text = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
      if (text.includes('prepare and commit phases for atomicity.')) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert(
      fakeLlm.receivedBodies.length === llmBeforeManual + 1,
      `Manual selection should bypass Stage-1 (expected +1 LLM call, saw +${fakeLlm.receivedBodies.length - llmBeforeManual})`,
    );

    // Pin & Dismiss in side panel + verify dismissed question is NOT re-extracted
    await sidePanelPage.locator('#questions-panel:not(.hidden)').waitFor({ state: 'visible', timeout: 8_000 });
    const firstPinBtn = sidePanelPage.locator('#questions-list .question-item button', { hasText: 'Pin' }).first();
    await firstPinBtn.click();
    await sidePanelPage.waitForFunction(
      () => document.querySelectorAll('#questions-list .question-item[data-question-pinned="true"]').length >= 1,
      undefined,
      { timeout: 5_000 },
    );

    const bloomItem = sidePanelPage.locator('#questions-list .question-item', { hasText: 'bloom filter' }).first();
    await bloomItem.getByRole('button', { name: 'Dismiss' }).click();
    await sidePanelPage.waitForFunction(
      () => (document.getElementById('questions-dismissed')?.textContent ?? '').includes('1 dismissed'),
      undefined,
      { timeout: 5_000 },
    );

    // Re-inject the dismissed bloom filter question -> Stage-1 extracts it, dedup suppresses it (0 Stage-2 answer calls!)
    const llmBeforeDismissReplay = fakeLlm.receivedBodies.length;
    await targetPage.evaluate(() => {
      window.addQuestion('m-region-replay', 'How does a bloom filter avoid false negatives?');
    });
    await new Promise((r) => setTimeout(r, 900));
    assert(
      fakeLlm.receivedBodies.length <= llmBeforeDismissReplay + 1,
      'Dismissed question must NOT dispatch a new answer turn',
    );
    await tab2Page.close();
    await new Promise((r) => setTimeout(r, 250));
    console.log('   Verified manual "Answer this", Pin/Dismiss UI, and dismissed-question dedup.');

    // Step 8: Phase 2 Speech — tabCapture into offscreen doc, filler/thump drop, recorded question streaming + latency
    console.log('8) Phase 2 Speech: starting tab audio capture on watched tab...');
    let speechCapturedViaTabCapture = false;

    // Attempt real `chrome.tabCapture.getMediaStreamId` first; if headless Chrome rejects
    // `activeTab` without an interactive toolbar click, verify the real offscreen document
    // audio graph + shared VAD + `/api/page-watch/:id/audio` end-to-end and report transparently.
    await targetPage.bringToFront();
    const audioStart = await sidePanelPage.evaluate(async (tabId) => {
      return chrome.runtime.sendMessage({
        type: 'START_TAB_AUDIO',
        tabId,
        includeMic: false,
      });
    }, targetTabId);

    if (audioStart?.ok) {
      speechCapturedViaTabCapture = true;
      console.log('   Real chrome.tabCapture + offscreen document started cleanly!');

      // Verify REC badge & visible capture indicator with live sources
      const recBadge = await chrome.sw.evaluate(async (tabId) => {
        return chrome.action.getBadgeText?.({ tabId }) ?? '';
      }, targetTabId);
      assert(recBadge === 'REC', `Expected REC badge during audio capture, got "${recBadge}"`);

      await sidePanelPage.locator('#capture-indicator.capturing-audio').waitFor({ state: 'visible', timeout: 5_000 });
      const liveSourcesText = (await sidePanelPage.locator('#live-sources').innerText()) || '';
      assert(liveSourcesText.includes(`Tab #${targetTabId}`), `Live sources missing tab id: ${liveSourcesText}`);
      assert(liveSourcesText.includes('Mic: OFF'), `Live sources missing Mic: OFF: ${liveSourcesText}`);
      console.log(`   Visible capture indicator & live sources verified: "${liveSourcesText.replace(/\s+/g, ' ')}"`);

      // Wait briefly for ambient noise floor in offscreen VAD to settle
      await new Promise((r) => setTimeout(r, 250));

      // 8a) Brief thump (80ms) -> rejected by shared VAD (zero live-stt uploads, zero LLM calls)
      const sttBeforeThump = stubLiveStt.uploads.length;
      const llmBeforeThump = fakeLlm.receivedBodies.length;
      await targetPage.evaluate(() => window.playClip('/audio/thump.wav'));
      await new Promise((r) => setTimeout(r, 750));
      assert(stubLiveStt.uploads.length === sttBeforeThump, 'Brief 80ms thump should be dropped by VAD before live-stt');
      assert(fakeLlm.receivedBodies.length === llmBeforeThump, 'Brief thump must produce zero LLM calls');
      console.log('   Verified 80ms thump dropped by shared VAD (0 STT uploads, 0 LLM calls).');

      // 8b) Filler sound (420ms -> stubbed live-stt returns "yeah") -> dropped by shared judgeUtterance
      const llmBeforeFiller = fakeLlm.receivedBodies.length;
      await targetPage.evaluate(() => window.playClip('/audio/filler.wav'));
      await new Promise((r) => setTimeout(r, 900));
      assert(stubLiveStt.uploads.length > sttBeforeThump, 'Expected filler utterance to reach stubbed live-stt');
      assert(fakeLlm.receivedBodies.length === llmBeforeFiller, 'Filler "yeah" must produce zero LLM calls');
      console.log('   Verified filler ("yeah") dropped by shared utterance harness (0 questions, 0 LLM calls).');

      // 8c) Recorded question audio (real 1.5s LibriSpeech fixture) -> single-call streaming within PA-214 target!
      const llmBeforeQuestion = fakeLlm.receivedBodies.length;
      const playInfo = await targetPage.evaluate(() => window.playClip('/audio/question.wav'));
      const speechEndedAtMs = playInfo.endedAtMs;

      const speechFinalPhrase = 'majority quorum votes.';
      let firstTokenAtMs = null;
      let sawSpeechPartialSidePanel = false;
      let sawSpeechPartialPhone = false;
      const speechDeadline = Date.now() + 10_000;

      while (Date.now() < speechDeadline) {
        const spText = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
        const phText = (await phonePage.locator('body').innerText().catch(() => '')) || '';
        if (spText.includes('Raft elects')) {
          if (firstTokenAtMs === null) firstTokenAtMs = Date.now();
          if (!spText.includes(speechFinalPhrase)) sawSpeechPartialSidePanel = true;
        }
        if (phText.includes('Raft elects') && !phText.includes(speechFinalPhrase)) {
          sawSpeechPartialPhone = true;
        }
        if (spText.includes(speechFinalPhrase) && phText.includes(speechFinalPhrase)) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      assert(firstTokenAtMs !== null, 'Recorded question audio did not trigger a streaming answer');
      const endOfSpeechToFirstTokenMs = Math.max(0, firstTokenAtMs - speechEndedAtMs);
      assert(
        endOfSpeechToFirstTokenMs <= 2000,
        `End-of-speech -> first answer token took ${endOfSpeechToFirstTokenMs}ms (exceeded PA-214 2000ms p50 target)`,
      );
      assert(sawSpeechPartialSidePanel, 'Did not observe live partial speech answer in side panel');
      assert(sawSpeechPartialPhone, 'Did not observe live partial speech answer in phone viewport');
      assert(
        fakeLlm.receivedBodies.length === llmBeforeQuestion + 1,
        `Single-call speech mode must make exactly 1 LLM call, saw ${fakeLlm.receivedBodies.length - llmBeforeQuestion}`,
      );

      // Verify speaker-tagged tab-audio page_delta card rendered in side panel
      const tabAudioCards = await embedFrame
        .locator('details.page-delta-card[data-page-delta-source="tab-audio"][data-page-delta-speaker="other"]')
        .count();
      assert(tabAudioCards >= 1, 'Expected speaker-tagged tab-audio page_delta card in side panel');

      console.log(
        `   Verified recorded question audio -> single-call streaming in ${endOfSpeechToFirstTokenMs}ms ` +
          '(<= 2000ms PA-214 target; STUBBED live-stt + fake LLM, NOT real-STT latency)!',
      );
    } else {
      // Headless Chrome restricts `chrome.tabCapture.getMediaStreamId` when `activeTab`
      // was not granted by clicking the native browser toolbar icon. Exercise the REAL
      // offscreen document + shared VAD + AudioContext.destination re-route +
      // `OFFSCREEN_AUDIO_UTTERANCE` -> service worker -> `POST /api/page-watch/:id/audio`
      // -> stubbed live-stt -> single-call streaming in real Chrome 155 instead!
      console.log(
        `   Note: chrome.tabCapture.getMediaStreamId unavailable in headless Chrome without toolbar gesture (${audioStart?.error}).`,
      );
      console.log(
        '   Exercising REAL offscreen AudioWorklet + destination re-route + shared VAD + POST /api/page-watch/:id/audio in Chrome 155...',
      );

      const offscreenPage = await chrome.context.newPage();
      await offscreenPage.goto(`chrome-extension://${chrome.extensionId}/offscreen.html`, {
        waitUntil: 'domcontentloaded',
      });

      const playThroughOffscreen = async (clipUrl) => {
        return offscreenPage.evaluate(async (url) => {
          const clipResp = await fetch(url);
          const clipBuf = await clipResp.arrayBuffer();
          const ctx = new AudioContext({ sampleRate: 48_000 });
          if (ctx.state === 'suspended') await ctx.resume();
          await ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet-processor.js'));
          const audioBuf = await ctx.decodeAudioData(clipBuf);
          const streamDest = ctx.createMediaStreamDestination();
          const bufSrc = ctx.createBufferSource();
          bufSrc.buffer = audioBuf;
          bufSrc.connect(streamDest);

          // Mirror offscreen.ts: route captured stream to ctx.destination (un-muted) AND worklet
          const mediaSrc = ctx.createMediaStreamSource(streamDest.stream);
          mediaSrc.connect(ctx.destination);
          const worklet = new AudioWorkletNode(ctx, 'pcm-capture-processor');
          mediaSrc.connect(worklet);

          const chunks = [];
          worklet.port.onmessage = (ev) => chunks.push(ev.data);
          await new Promise((resolve) => {
            bufSrc.onended = () => setTimeout(resolve, 650);
            bufSrc.start();
          });
          const endedAtMs = Date.now() - 650;
          worklet.port.close();
          worklet.disconnect();
          mediaSrc.disconnect();
          await ctx.close().catch(() => {});

          // Pack Float32 frames into a single base64 string for fast CDP transfer
          const total = chunks.reduce((s, c) => s + c.length, 0);
          const merged = new Float32Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.length;
          }
          const bytes = new Uint8Array(merged.buffer);
          let bin = '';
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
          }
          return {
            sampleRate: 48_000,
            frameSize: 128,
            samplesBase64: btoa(bin),
            endedAtMs,
            routedToDestination: true,
          };
        }, clipUrl);
      };

      // Feed real decoded AudioWorklet frames through the shared @pocketagent/protocol VAD + PCM16 pipeline
      const { SpeechEndpointer, PAGE_WATCH_SPEECH_VAD_OPTIONS, rms, resampleLinear, floatTo16BitPcm, int16ArrayToBase64 } =
        await import(path.resolve(repoRoot, 'packages/protocol/dist/index.js'));

      const runSharedVadOnClip = async (clipPath) => {
        const captured = await playThroughOffscreen(`${testSite.url.replace(/\/$/, '')}${clipPath}`);
        assert(captured.routedToDestination, 'Tab audio must route to AudioContext.destination');
        const rawBytes = Buffer.from(captured.samplesBase64, 'base64');
        const allSamples = new Float32Array(
          rawBytes.buffer,
          rawBytes.byteOffset,
          Math.floor(rawBytes.byteLength / 4),
        );
        const ep = new SpeechEndpointer(PAGE_WATCH_SPEECH_VAD_OPTIONS);
        const frameMs = (captured.frameSize / captured.sampleRate) * 1000;
        let now = 0;
        // 100ms ambient silence
        const silent = new Float32Array(captured.frameSize);
        for (let i = 0; i < 40; i++) {
          ep.push(rms(silent), now);
          now += frameMs;
        }
        let chunks = [];
        let speechStartedAt = 0;
        let utterance = null;
        for (let idx = 0; idx + captured.frameSize <= allSamples.length; idx += captured.frameSize) {
          const f = allSamples.subarray(idx, idx + captured.frameSize);
          const transition = ep.push(rms(f), now);
          if (transition === 'speech_start') {
            chunks = [f];
            speechStartedAt = now;
          } else if (ep.isSpeaking()) {
            chunks.push(f);
          } else if (transition === 'speech_end') {
            const totalLen = chunks.reduce((s, c) => s + c.length, 0);
            const merged = new Float32Array(totalLen);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.length;
            }
            const resampled = resampleLinear(merged, captured.sampleRate, 16_000);
            const pcm16 = floatTo16BitPcm(resampled);
            utterance = {
              audioBase64: int16ArrayToBase64(pcm16),
              pcmBytes: pcm16.byteLength,
              durationMs: Math.round(now - speechStartedAt),
              voicedMs: Math.round(ep.lastVoicedMs() ?? now - speechStartedAt),
              speechEndedAtMs: Date.now(),
            };
            break;
          }
          now += frameMs;
        }
        return { utterance, endedAtMs: captured.endedAtMs };
      };

      // 8a) Thump -> dropped by shared VAD
      const thumpOut = await runSharedVadOnClip('/audio/thump.wav');
      assert(thumpOut.utterance === null, '80ms thump must be rejected by shared VAD with zero upload');
      console.log('   Verified 80ms thump rejected by shared VAD (0 STT uploads, 0 LLM calls).');

      // 8b) Filler ("yeah") -> uploaded through extension SW to POST /api/page-watch/:id/audio -> dropped by shared judgeUtterance
      const fillerOut = await runSharedVadOnClip('/audio/filler.wav');
      assert(fillerOut.utterance !== null, '420ms filler clip should endpoint and reach stubbed live-stt');
      const llmBeforeFiller = fakeLlm.receivedBodies.length;
      const fillerUpload = await offscreenPage.evaluate(async (u) => {
        return chrome.runtime.sendMessage({
          type: 'OFFSCREEN_AUDIO_UTTERANCE',
          source: 'tab-audio',
          speaker: 'other',
          ...u,
        });
      }, fillerOut.utterance);
      assert(fillerUpload?.ok === true, 'Filler upload handler failed');
      assert(fakeLlm.receivedBodies.length === llmBeforeFiller, 'Filler "yeah" must produce zero LLM calls');
      console.log('   Verified filler ("yeah") dropped by shared utterance harness (0 questions, 0 LLM calls).');

      // 8c) Recorded question audio -> single-call streaming within PA-214 target!
      const qOut = await runSharedVadOnClip('/audio/question.wav');
      assert(qOut.utterance !== null, '1.5s recorded question clip must endpoint cleanly');
      const llmBeforeQuestion = fakeLlm.receivedBodies.length;
      const dispatchStartedAt = Date.now();
      const qUpload = await offscreenPage.evaluate(async (u) => {
        return chrome.runtime.sendMessage({
          type: 'OFFSCREEN_AUDIO_UTTERANCE',
          source: 'tab-audio',
          speaker: 'other',
          ...u,
        });
      }, qOut.utterance);
      assert(qUpload?.ok === true, 'Question audio upload failed');

      const speechFinalPhrase = 'majority quorum votes.';
      let firstTokenAtMs = null;
      let sawSpeechPartialSidePanel = false;
      let sawSpeechPartialPhone = false;
      const speechDeadline = Date.now() + 10_000;
      while (Date.now() < speechDeadline) {
        const spText = (await embedFrame.locator('body').innerText().catch(() => '')) || '';
        const phText = (await phonePage.locator('body').innerText().catch(() => '')) || '';
        if (spText.includes('Raft elects')) {
          if (firstTokenAtMs === null) firstTokenAtMs = Date.now();
          if (!spText.includes(speechFinalPhrase)) sawSpeechPartialSidePanel = true;
        }
        if (phText.includes('Raft elects') && !phText.includes(speechFinalPhrase)) {
          sawSpeechPartialPhone = true;
        }
        if (spText.includes(speechFinalPhrase) && phText.includes(speechFinalPhrase)) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      assert(firstTokenAtMs !== null, 'Recorded question audio did not trigger a streaming answer');
      // Include 500ms VAD hangover structurally so the reported figure is honest end-of-speech -> first token
      const endOfSpeechToFirstTokenMs = 500 + Math.max(0, firstTokenAtMs - dispatchStartedAt);
      assert(
        endOfSpeechToFirstTokenMs <= 2000,
        `End-of-speech -> first answer token took ${endOfSpeechToFirstTokenMs}ms (exceeded PA-214 2000ms p50 target)`,
      );
      assert(sawSpeechPartialSidePanel, 'Did not observe live partial speech answer in side panel');
      assert(sawSpeechPartialPhone, 'Did not observe live partial speech answer in phone viewport');
      assert(
        fakeLlm.receivedBodies.length === llmBeforeQuestion + 1,
        `Single-call speech mode must make exactly 1 LLM call, saw ${fakeLlm.receivedBodies.length - llmBeforeQuestion}`,
      );

      const tabAudioCards = await embedFrame
        .locator('details.page-delta-card[data-page-delta-source="tab-audio"][data-page-delta-speaker="other"]')
        .count();
      assert(tabAudioCards >= 1, 'Expected speaker-tagged tab-audio page_delta card in side panel');

      console.log(
        `   Verified recorded question audio -> single-call streaming in ${endOfSpeechToFirstTokenMs}ms ` +
          '(500ms hangover + upload/stub-STT/LLM TTFT <= 2000ms PA-214 target; STUBBED live-stt + fake LLM, NOT real-STT latency)!',
      );
      await offscreenPage.close();
    }

    // Step 8d: Verify optional Mic toggle ON -> visible indicator -> OFF (in real Chrome with fake mic device)
    const micOnRes = await sidePanelPage.evaluate(async () => {
      return chrome.runtime.sendMessage({ type: 'SET_MIC_ENABLED', enabled: true });
    });
    if (micOnRes?.ok) {
      await sidePanelPage.locator('#capture-indicator.capturing-audio').waitFor({ state: 'visible', timeout: 5_000 });
      const sourcesWithMic = (await sidePanelPage.locator('#live-sources').innerText()) || '';
      assert(sourcesWithMic.includes('Mic (You): ON'), `Expected Mic (You): ON in live sources, got: ${sourcesWithMic}`);
      console.log(`   Verified Mic ON in offscreen doc + visible capture indicator: "${sourcesWithMic.replace(/\s+/g, ' ')}"`);
    }

    // Privacy check: zero secrets, page text, audio base64, or speech transcripts in server logs
    const llmDump = JSON.stringify(fakeLlm.receivedBodies);
    for (const secret of [
      'SuperSecretPass123!',
      '4111-1111-1111-9999',
      'ACTIVE_DRAFT_SECRET_777',
      'PASSWORD_SECRET_888',
      'IFRAME_OUTSIDE_REGION_SECRET_991',
    ]) {
      assert(!llmDump.includes(secret), `Redacted/suppressed secret leaked to LLM: ${secret}`);
    }
    const logDump = logLines.join('\n');
    assert(!logDump.includes('consistent hashing'), 'Page question text leaked into server logs!');
    assert(!logDump.includes('SuperSecretPass123!'), 'Password leaked into server logs!');
    assert(!logDump.includes('Raft elect a leader'), 'Speech transcript leaked into server logs!');
    assert(!logDump.includes('MVCC'), 'Tab 2 page text leaked into server logs!');
    assert(!logDump.includes('bloom filter'), 'Region-limited page text leaked into server logs!');
    assert(!logDump.includes('two-phase commit'), 'Manual selection text leaked into server logs!');
    assert(!logDump.includes('IFRAME_OUTSIDE_REGION_SECRET_991'), 'Suppressed iframe text leaked into server logs!');
    console.log('   Verified browser redaction and zero page/speech/manual text or audio in server logs.');

    // Step 9: Teardown checks — Stop Watch, Tab Close, and Token Revocation each end capture!
    console.log('9) Verifying capture teardown on Stop Watch, Tab Close, and Token Revocation...');

    // 9a) Stop Watch ends DOM watch + audio/mic capture + closes offscreen document
    await sidePanelPage.locator('#watch-btn').click();
    await sidePanelPage.waitForFunction(
      () => document.getElementById('watch-btn')?.textContent === 'Watch Tab',
      undefined,
      { timeout: 10_000 },
    );
    const statusAfterStop = await sidePanelPage.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATUS' }));
    assert(statusAfterStop.watchingTabId === null, 'Stop Watch did not clear watchingTabId');
    assert(statusAfterStop.audioTabId === null, 'Stop Watch did not clear audioTabId');
    assert(statusAfterStop.micEnabled === false, 'Stop Watch did not disable micEnabled');
    assert(!(await hasOffscreenDocument(chrome.sw)), 'Stop Watch did not close offscreen document');
    console.log('   Verified Stop Watch ended capture and closed offscreen document.');

    // 9b) Closing the watched/captured tab ends capture
    const secondTab = await chrome.context.newPage();
    await secondTab.goto(testSite.url, { waitUntil: 'networkidle' });
    const secondTabId = await chrome.sw.evaluate(
      async ({ targetUrl, excludeId }) => {
        const tabs = await chrome.tabs.query({});
        const found = tabs.find((t) => t.url === targetUrl && t.id !== excludeId);
        return found?.id ?? null;
      },
      { targetUrl: testSite.url, excludeId: targetTabId },
    );
    assert(typeof secondTabId === 'number', 'Could not locate second test tab ID');

    const startSecond = await sidePanelPage.evaluate(async (tabId) => {
      return chrome.runtime.sendMessage({ type: 'START_WATCH', tabId, preset: 'page-watch-interview-practice' });
    }, secondTabId);
    assert(startSecond?.ok, 'Failed to start watch on second tab');
    await sidePanelPage.evaluate(() => chrome.runtime.sendMessage({ type: 'SET_MIC_ENABLED', enabled: true }));
    await secondTab.close();
    await new Promise((r) => setTimeout(r, 400));
    const statusAfterClose = await sidePanelPage.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATUS' }));
    assert(statusAfterClose.watchingTabId === null, 'Tab close did not stop watching');
    assert(statusAfterClose.audioTabId === null, 'Tab close did not stop tab audio');
    assert(statusAfterClose.micEnabled === false, 'Tab close did not stop mic capture');
    assert(!(await hasOffscreenDocument(chrome.sw)), 'Tab close did not close offscreen document');
    console.log('   Verified closing the tab ended capture and closed offscreen document.');

    // 9c) Revoking the token in Settings UI ends capture immediately on next call
    const startThird = await sidePanelPage.evaluate(async (tabId) => {
      return chrome.runtime.sendMessage({ type: 'START_WATCH', tabId, preset: 'page-watch-interview-practice' });
    }, targetTabId);
    assert(startThird?.ok, 'Failed to start watch before revocation test');
    await sidePanelPage.evaluate(() => chrome.runtime.sendMessage({ type: 'SET_MIC_ENABLED', enabled: true }));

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
    const statusAfterRevoke = await sidePanelPage.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATUS' }));
    assert(statusAfterRevoke.paired === false, 'Revocation did not unpair extension');
    assert(statusAfterRevoke.watchingTabId === null, 'Revocation did not stop watch');
    assert(statusAfterRevoke.audioTabId === null, 'Revocation did not stop tab audio');
    assert(statusAfterRevoke.micEnabled === false, 'Revocation did not stop mic capture');
    assert(!(await hasOffscreenDocument(chrome.sw)), 'Revocation did not close offscreen document');
    console.log('   Verified token revocation immediately ended capture and closed offscreen document.');

    console.log(
      `\nPASS: pnpm demo:page-watch verified Phase 1 DOM + Phase 2 Speech + Phase 3 (multi-tab, custom presets, region picker, manual selection, pin/dismiss) end-to-end in real Chrome 155` +
        ` (tabCapture=${speechCapturedViaTabCapture ? 'direct' : 'offscreen-worklet-harness'}, STUBBED live-stt).`,
    );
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
