import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import { authHeaders, createTestApp } from './helpers.js';

const GENERATED_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const EDITED_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x03,
]);

function sseTextResponse(text: string): Response {
  const body =
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function parseSseEvents(rawBody: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const chunk of rawBody.split('\n\n')) {
    const line = chunk
      .split('\n')
      .find((l) => l.startsWith('data: '));
    if (!line) continue;
    const jsonText = line.slice('data: '.length).trim();
    if (!jsonText || jsonText === '[DONE]') continue;
    events.push(JSON.parse(jsonText) as AgentEvent);
  }
  return events;
}

describe('Direct prompt-to-image model execution in Pocket Agent chats', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('sends prompt directly to selected image model (generate and edit) without chat LLM or approval gate', async () => {
    const seenCalls: Array<{ url: string; body?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenCalls.push({ url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

      if (url === 'https://api.ideogram.ai/v2/image/generate/ideogram-4-6') {
        return new Response(new Uint8Array(GENERATED_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url === 'https://api.ideogram.ai/v2/image/precise-edit/ideogram-4-6') {
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(new Uint8Array(EDITED_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.includes('/chat/completions')) {
        return sseTextResponse('Chat model received the follow-up.');
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-direct-img-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      fetchImpl,
    );
    cleanups.push(t.cleanup);

    // 1. Add a chat model and set it as the initial global lastModelId
    const chatProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'OpenAI Chat', kind: 'openai', apiKey: 'sk-chat' },
      })
    ).json<{ id: string }>();
    const chatModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: chatProv.id, modelId: 'gpt-4o', label: 'GPT-4o', capabilities: ['chat'] },
      })
    ).json<{ id: string }>();

    // 2. Add a dedicated image-only model (notice stickerImageModelId is NOT set, proving the selected model is used directly)
    const imgProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'Ideogram', kind: 'ideogram', apiKey: 'ideo-key' },
      })
    ).json<{ id: string }>();
    const imgModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: imgProv.id, modelId: 'ideogram-4-6', label: 'Ideogram 4.6', capabilities: ['image'] },
      })
    ).json<{ id: string }>();

    // Create chat on chat model, send one chat message to populate global settings.lastModelId
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: chatModel.id },
      })
    ).json<{ id: string }>();

    const firstChatTurn = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Hello chat' },
    });
    expect(firstChatTurn.statusCode).toBe(200);
    expect(seenCalls.filter((c) => c.url.includes('/chat/completions'))).toHaveLength(1);

    // 3. Switch chat's model selection to the dedicated image model
    const patchRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/planner/chats/${chat.id}`,
      headers: authHeaders(t.cookie),
      payload: { modelId: imgModel.id },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json<{ lastModelId: string }>().lastModelId).toBe(imgModel.id);

    // 4. Send a prompt directly — should call Ideogram generate directly, NOT chat completions
    const callsBeforeGen = seenCalls.length;
    const genRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Minimalist mountain sunrise' },
    });
    expect(genRes.statusCode).toBe(200);
    const genEvents = parseSseEvents(genRes.body);
    expect(genEvents.some((e) => e.kind === 'permission_request')).toBe(false);
    expect(genEvents.some((e) => e.kind === 'tool_use')).toBe(false);
    const genText = genEvents.find((e) => e.kind === 'text');
    expect(genText?.kind === 'text' ? genText.text : '').toMatch(/!\[Minimalist mountain sunrise\]\(artifact:minimalist-mountain-sunrise\.png\)/);
    expect(genEvents.find((e) => e.kind === 'turn_complete')).toMatchObject({
      kind: 'turn_complete',
      isError: false,
    });

    const newCallsAfterGen = seenCalls.slice(callsBeforeGen);
    expect(newCallsAfterGen.map((c) => c.url)).toEqual([
      'https://api.ideogram.ai/v2/image/generate/ideogram-4-6',
    ]);
    expect(JSON.parse(newCallsAfterGen[0]!.body!)).toMatchObject({
      prompt: 'Minimalist mountain sunrise',
    });

    // Global settings.lastModelId must remain on the chat model!
    const settingsRes = await t.app.inject({
      method: 'GET',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
    });
    expect(settingsRes.json<{ lastModelId: string }>().lastModelId).toBe(chatModel.id);

    // Artifact exists and is downloadable via chat artifacts route
    const artifactsRes = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${chat.id}/artifacts`,
      headers: authHeaders(t.cookie),
    });
    expect(artifactsRes.json<{ artifacts: Array<{ name: string }> }>().artifacts.map((a) => a.name)).toContain(
      'minimalist-mountain-sunrise.png',
    );

    // 5. Attach an inline image while image model is selected -> routes directly to image edit
    const callsBeforeEdit = seenCalls.length;
    const editRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: {
        content: 'Add purple clouds',
        image: { mediaType: 'image/png', data: GENERATED_PNG.toString('base64') },
      },
    });
    expect(editRes.statusCode).toBe(200);
    const editEvents = parseSseEvents(editRes.body);
    const editText = editEvents.find((e) => e.kind === 'text');
    expect(editText?.kind === 'text' ? editText.text : '').toMatch(/!\[Add purple clouds\]\(artifact:add-purple-clouds\.png\)/);
    expect(seenCalls.slice(callsBeforeEdit).map((c) => c.url)).toEqual([
      'https://api.ideogram.ai/v2/image/precise-edit/ideogram-4-6',
    ]);

    // 6. Switching back to the chat model continues normal chat completions
    await t.app.inject({
      method: 'PATCH',
      url: `/api/planner/chats/${chat.id}`,
      headers: authHeaders(t.cookie),
      payload: { modelId: chatModel.id },
    });
    const callsBeforeFollowUp = seenCalls.length;
    const followUpRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Describe the picture you just made' },
    });
    expect(followUpRes.statusCode).toBe(200);
    const followUpEvents = parseSseEvents(followUpRes.body);
    expect(followUpEvents.find((e) => e.kind === 'text')).toMatchObject({
      kind: 'text',
      text: 'Chat model received the follow-up.',
    });
    expect(seenCalls.slice(callsBeforeFollowUp).some((c) => c.url.includes('/chat/completions'))).toBe(true);
  });

  it('handles direct image errors cleanly and falls back to chat model for auto-titling', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes('/images/generations')) {
        return new Response(JSON.stringify({ error: { message: 'Safety filter rejected prompt' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/chat/completions')) {
        return sseTextResponse('Rocket Launch Art');
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-direct-img-err-')));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const t = await createTestApp(
      {
        POCKETAGENT_DATA_DIR: dataDir,
        POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
      },
      undefined,
      undefined,
      undefined,
      fetchImpl,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { plannerAiTitles: true },
    );
    cleanups.push(t.cleanup);

    const chatProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'OpenAI', kind: 'openai', apiKey: 'sk-test' },
      })
    ).json<{ id: string }>();
    await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: { providerId: chatProv.id, modelId: 'gpt-4o-mini', label: 'GPT-4o mini', capabilities: ['chat'] },
    });
    const imgModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: chatProv.id, modelId: 'gpt-image-1', label: 'GPT Image 1', capabilities: ['image'] },
      })
    ).json<{ id: string }>();

    // Start an untitled chat directly on the image model
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: imgModel.id },
      })
    ).json<{ id: string }>();

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Draw a rocket launch' },
    });
    expect(res.statusCode).toBe(200);
    await t.context.plannerChats.settleAiTitles();

    const events = parseSseEvents(res.body);
    const notice = events.find((e) => e.kind === 'notice');
    expect(notice).toMatchObject({
      kind: 'notice',
      level: 'error',
    });
    expect(notice?.kind === 'notice' ? notice.text : '').toMatch(/Image generation failed:/);
    expect(events.find((e) => e.kind === 'turn_complete')).toMatchObject({
      kind: 'turn_complete',
      isError: true,
    });
    // AI title fallback used the chat model, never the image-only model
    expect(seenUrls.some((u) => u.includes('/images/generations'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('/chat/completions'))).toBe(true);
  });
});
