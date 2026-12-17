import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserContextSseEvent } from '@pocketagent/protocol';
import {
  buildSpeechQuestionExtractionMessages,
  isNearDuplicateQuestion,
  questionTokens,
} from '../src/page-watch/fence.js';
import {
  findPlannerTool,
  PARALLEL_SAFE_TOOLS,
  TOOL_INTEGRATION_DISABLED,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { createTestApp, type TestApp } from './helpers.js';

const PINNED_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const PINNED_ORIGIN = `chrome-extension://${PINNED_EXT_ID}`;

/** Small valid 16kHz PCM16 snippet encoded as base64. */
const SAMPLE_PCM16_BASE64 = Buffer.from(new Int16Array(1600).fill(1200).buffer).toString('base64');

function startStubLiveStt(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

function makeStreamingSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        const frame = {
          id: 'chatcmpl-pw-speech',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      const done = {
        id: 'chatcmpl-pw-speech',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 24, completion_tokens: chunks.length },
      };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(done)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function plannerDepsFor(t: TestApp): PlannerToolDeps {
  const {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    conversations,
    agyTranscripts,
    piTranscripts,
  } = t.context;
  return {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    pageWatch: t.context.pageWatch,
    workspaceId: t.context.plannerWorkspaces.getDefault()?.id ?? null,
    webSearch: TOOL_INTEGRATION_DISABLED,
    urlFetch: TOOL_INTEGRATION_DISABLED,
  };
}

describe('Browser Context: Live audio transcript, Stage-1 question detection & SSE stream', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function seedFastModel(t: TestApp): Promise<void> {
    const s = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key' },
    });
    expect(s.statusCode).toBe(200);
    const m = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: { cookie: t.cookie },
      payload: { modelId: 'fast-speech-model', label: 'Fast Speech Model' },
    });
    expect(m.statusCode).toBe(201);
    const createdModel = m.json() as { id?: string; model?: { id: string } };
    const modelId = createdModel.id ?? createdModel.model?.id;
    expect(modelId).toBeTruthy();
    const p = await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: { cookie: t.cookie },
      payload: { fastModelId: modelId },
    });
    expect(p.statusCode).toBe(200);
  }

  it('builds nonce-fenced speech question extraction messages and deduplicates near-duplicates', () => {
    const built = buildSpeechQuestionExtractionMessages({
      source: 'tab-audio',
      speaker: 'other',
      transcript: 'How does Raft elect a new leader?',
      url: 'https://meet.example/room?token=secret',
      title: 'System Design Interview',
      recentLines: [
        {
          source: 'mic',
          speaker: 'user',
          text: 'I usually partition by tenant id.',
          capturedAt: Date.now() - 5_000,
        },
      ],
    });
    const serialized = JSON.stringify(built.messages);
    expect(serialized).toContain(`nonce=${built.nonce}`);
    expect(serialized).toContain('How does Raft elect a new leader?');
    expect(serialized).toContain('I usually partition by tenant id.');
    expect(serialized).not.toContain('token=secret');

    const existing = [questionTokens('How does Raft elect a new leader?')];
    expect(isNearDuplicateQuestion('How does Raft elect a new leader?', existing)).toBe(true);
    expect(isNearDuplicateQuestion('What is the time complexity of heapsort?', existing)).toBe(false);
  });

  it('transcribes audio, drops filler, detects questions without auto-answering, emits SSE events, and exposes get_live_audio_transcript', async () => {
    const SECRET_SPOKEN_MARKER = 'UNIQUE_SPOKEN_INTERVIEW_Q_88214';
    let nextTranscript = 'yeah';
    const stt = await startStubLiveStt((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          text: nextTranscript,
          words: nextTranscript.split(/\s+/).map((word) => ({ word, probability: 0.96 })),
        }),
      );
    });
    cleanups.push(() => stt.close());

    const logChunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logChunks.push(chunk.toString('utf8'));
        cb();
      },
    });

    const llmCalls: unknown[] = [];
    const t = await createTestApp(
      {
        POCKETAGENT_EXTENSION_ID: PINNED_EXT_ID,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      async (_input, init) => {
        llmCalls.push(init?.body ? JSON.parse(String(init.body)) : null);
        return makeStreamingSseResponse([
          JSON.stringify({
            questions: [
              {
                id: 'q-raft',
                text: `How does Raft handle split brain (${SECRET_SPOKEN_MARKER})?`,
                sourceRefs: ['u1'],
                confidence: 0.95,
              },
            ],
          }),
        ]);
      },
      undefined,
      undefined,
      logStream,
    );
    cleanups.push(() => t.cleanup());

    // Configure live-stt + fast model
    const sttPatch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: { cookie: t.cookie },
      payload: { liveSttUrl: stt.url },
    });
    expect(sttPatch.statusCode).toBe(200);
    await seedFastModel(t);

    // Pair extension
    const codeRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/page-watch/pair-code',
      headers: { cookie: t.cookie },
      payload: { label: 'Audio Chrome' },
    });
    const { code } = codeRes.json() as { code: string };
    const exRes = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: PINNED_ORIGIN },
      payload: { code },
    });
    const extToken = (exRes.json() as { token: string }).token;
    const extHeaders = {
      origin: PINNED_ORIGIN,
      authorization: `Bearer ${extToken}`,
    };

    // Subscribe to in-process SSE broadcaster to observe emitted events
    const sseEvents: BrowserContextSseEvent[] = [];
    const unsub = t.context.pageWatch.subscribe((ev) => sseEvents.push(ev));
    cleanups.push(async () => unsub());

    // 1. Filler utterance ("yeah") is dropped -> no LLM call, not ingested
    nextTranscript = 'yeah';
    const fillerRes = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/audio',
      headers: extHeaders,
      payload: {
        audio: { data: SAMPLE_PCM16_BASE64, durationMs: 450 },
        source: 'tab-audio',
        tabId: 12,
        url: 'https://meet.example/call',
        title: 'Tech Screen',
        seq: 1,
        voicedMs: 350,
      },
    });
    expect(fillerRes.statusCode).toBe(200);
    expect(fillerRes.json()).toMatchObject({
      ok: true,
      verdict: 'drop',
      ingested: false,
      detectedQuestions: [],
    });
    expect(llmCalls).toHaveLength(0);

    // 2. Real question from tab-audio -> ingested, fast-model detects question, NO auto-created chat!
    nextTranscript = `How does Raft handle split brain ${SECRET_SPOKEN_MARKER}?`;
    const qRes = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/audio',
      headers: extHeaders,
      payload: {
        audio: { data: SAMPLE_PCM16_BASE64, durationMs: 1800 },
        source: 'tab-audio',
        tabId: 12,
        url: 'https://meet.example/call',
        title: 'Tech Screen',
        seq: 2,
        voicedMs: 1400,
      },
    });
    expect(qRes.statusCode).toBe(200);
    const qBody = qRes.json() as {
      ok: true;
      verdict: string;
      ingested: boolean;
      detectedQuestions: Array<{ id: string; text: string; speaker: string }>;
    };
    expect(qBody.verdict).toBe('send');
    expect(qBody.ingested).toBe(true);
    expect(qBody.detectedQuestions).toHaveLength(1);
    expect(qBody.detectedQuestions[0]?.speaker).toBe('other');
    expect(qBody.detectedQuestions[0]?.text).toContain(SECRET_SPOKEN_MARKER);
    expect(llmCalls).toHaveLength(1);

    // Critically: zero Pocket Agent chats were auto-created or auto-answered!
    const chatsRes = await t.app.inject({
      method: 'GET',
      url: '/api/planner/chats',
      headers: { cookie: t.cookie },
    });
    expect(chatsRes.statusCode).toBe(200);
    expect((chatsRes.json() as { chats: unknown[] }).chats).toHaveLength(0);

    // SSE emitted transcript_updated + question_detected
    expect(sseEvents.some((e) => e.kind === 'transcript_updated')).toBe(true);
    expect(sseEvents.some((e) => e.kind === 'question_detected')).toBe(true);

    // 3. Pocket Agent tool `get_live_audio_transcript` returns nonce-fenced transcript & detected question
    const transcriptTool = findPlannerTool('get_live_audio_transcript');
    expect(transcriptTool).toBeDefined();
    expect(transcriptTool?.readOnly).toBe(true);
    expect(PARALLEL_SAFE_TOOLS.has('get_live_audio_transcript')).toBe(true);

    const transcriptText = (await transcriptTool!.execute(plannerDepsFor(t), {})) as string;
    expect(transcriptText).toContain('<<<BROWSER_CONTEXT_UNTRUSTED');
    expect(transcriptText).toContain('<<<END_BROWSER_CONTEXT_UNTRUSTED');
    expect(transcriptText).toContain(SECRET_SPOKEN_MARKER);

    // 4. Extension triggers focus-answer -> emits answer_requested SSE event
    const questionId = qBody.detectedQuestions[0]!.id;
    const focusRes = await t.app.inject({
      method: 'POST',
      url: `/api/page-watch/questions/${encodeURIComponent(questionId)}/focus-answer`,
      headers: extHeaders,
    });
    expect(focusRes.statusCode).toBe(200);
    expect(sseEvents.some((e) => e.kind === 'answer_requested' && e.question.id === questionId)).toBe(true);

    // 5. Browser dismisses question -> emits question_dismissed and removes it from active list
    const dismissRes = await t.app.inject({
      method: 'POST',
      url: `/api/browser-context/questions/${encodeURIComponent(questionId)}/dismiss`,
      headers: { cookie: t.cookie },
    });
    expect(dismissRes.statusCode).toBe(200);
    expect(sseEvents.some((e) => e.kind === 'question_dismissed' && e.questionId === questionId)).toBe(true);

    // 6. Clear cached context resets utterances & emits context_cleared
    const clearRes = await t.app.inject({
      method: 'POST',
      url: '/api/browser-context/clear',
      headers: { cookie: t.cookie },
    });
    expect(clearRes.statusCode).toBe(204);
    expect(sseEvents.some((e) => e.kind === 'context_cleared')).toBe(true);

    // 7. Zero speech transcript content written to SQLite or server logs
    const tables = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    for (const tbl of tables) {
      const rows = t.db.prepare(`SELECT * FROM "${tbl.name}"`).all();
      expect(JSON.stringify(rows), `table ${tbl.name}`).not.toContain(SECRET_SPOKEN_MARKER);
    }
    expect(logChunks.join('')).not.toContain(SECRET_SPOKEN_MARKER);
  });

  it('streams initial snapshot and live updates over GET /api/browser-context/events SSE', async () => {
    const t = await createTestApp({ POCKETAGENT_EXTENSION_ID: PINNED_EXT_ID });
    cleanups.push(() => t.cleanup());

    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/browser-context/events`, {
      headers: { cookie: t.cookie, accept: 'text/event-stream' },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const readNext = async (): Promise<BrowserContextSseEvent> => {
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('SSE stream ended prematurely');
        buf += decoder.decode(value, { stream: true });
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const frame = buf.slice(0, idx);
          const dataLine = frame
            .split('\n')
            .find((l) => l.startsWith('data:'));
          if (dataLine) {
            return JSON.parse(dataLine.slice(5).trim()) as BrowserContextSseEvent;
          }
          buf = buf.slice(idx + 2);
        }
      }
    };

    // First event is the initial snapshot
    const first = await readNext();
    expect(first.kind).toBe('snapshot');

    // Sync a CoderPad snapshot -> SSE delivers coderpad_updated
    const minted = t.context.pageWatchTokens.mint('SSE Ext');
    await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/coderpad/sync',
      headers: {
        origin: PINNED_ORIGIN,
        authorization: `Bearer ${minted.token}`,
      },
      payload: {
        pad_url: 'https://app.coderpad.io/SSE-PAD',
        active_file: 'app.js',
        files: [{ path: 'app.js', content: 'console.log(1);' }],
      },
    });

    const second = await readNext();
    expect(second.kind).toBe('coderpad_updated');
    if (second.kind === 'coderpad_updated') {
      expect(second.coderpad?.activeFile).toBe('app.js');
    }

    ac.abort();
  });
});
