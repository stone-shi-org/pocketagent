import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IDEOGRAM_PROVIDER_DEFAULTS,
  isApiKeyProviderKind,
  isImageProviderKind,
} from '@pocketagent/protocol';
import { IdeogramPlannerProvider, ideogramEditImage } from '../src/planner/ideogram-provider.js';
import { inferCapabilitiesFromModelId } from '../src/planner/model-capabilities.js';
import { authHeaders, createTestApp } from './helpers.js';

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const EDITED_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02,
]);

function sseResponse(lines: string[]): Response {
  const body = lines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function callToolResponse(name: string, args: Record<string, unknown>, id: string): Response {
  return sseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }),
  ]);
}

function textResponse(text: string): Response {
  return sseResponse([
    JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }),
  ]);
}

describe('Ideogram native provider & edit_image across Ideogram, Gemini, and OpenAI-compatible', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('registers ideogram as an API-key image provider kind with default models and capability heuristic', () => {
    expect(isApiKeyProviderKind('ideogram')).toBe(true);
    expect(isImageProviderKind('ideogram')).toBe(true);
    expect(IDEOGRAM_PROVIDER_DEFAULTS.baseUrl).toBe('https://api.ideogram.ai');
    expect(IDEOGRAM_PROVIDER_DEFAULTS.defaultModels).toContain('ideogram-4-6');
    expect(inferCapabilitiesFromModelId('ideogram-4-6')).toEqual(['image']);
    expect(inferCapabilitiesFromModelId('ideogram-v3')).toEqual(['image']);
  });

  it('tests Ideogram models with Api-Key header and blocks disallowed image download hosts (SSRF)', async () => {
    const seen: Array<{ url: string; apiKey: string | null }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, apiKey: headers.get('Api-Key') });
      if (url === 'https://api.ideogram.ai/v2/image/generate/ideogram-4-6') {
        return new Response(
          JSON.stringify({
            data: [{ url: 'https://storage.googleapis.com/ideogram-output/test.png' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://storage.googleapis.com/ideogram-output/test.png') {
        return new Response(new Uint8Array(SAMPLE_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const provider = new IdeogramPlannerProvider({
      apiKey: 'ideo-secret-123',
      fetchImpl,
    });

    const models = await provider.listModelsDetailed();
    expect(models.map((m) => m.id)).toContain('ideogram-4-6');
    expect(models[0]?.capabilities).toEqual(['image']);

    const testRes = await provider.test('ideogram-4-6');
    expect(testRes.ok).toBe(true);
    expect(testRes.message).toMatch(/Generated test image \(image\/png/i);
    expect(seen[0]).toEqual({
      url: 'https://api.ideogram.ai/v2/image/generate/ideogram-4-6',
      apiKey: 'ideo-secret-123',
    });

    // Disallowed non-Ideogram / non-GCS download URL must be refused.
    const evilFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ url: 'http://169.254.169.254/latest/meta-data/' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    await expect(
      ideogramEditImage({
        apiKey: 'ideo-secret-123',
        model: 'ideogram-4-6',
        prompt: 'Make the sky blue',
        imageBytes: SAMPLE_PNG,
        imageMimeType: 'image/png',
        imageFileName: 'src.png',
        fetchImpl: evilFetch,
      }),
    ).rejects.toThrow(/disallowed image host/i);
  });

  it('edits images via Ideogram v2 precise-edit, Ideogram v3 edit, Gemini generateContent, and OpenAI /v1/images/edits', async () => {
    const seenUrls: string[] = [];
    const seenAuth: Array<string | null> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenUrls.push(url);
      seenAuth.push(headers.get('Api-Key') ?? headers.get('x-goog-api-key') ?? headers.get('authorization'));

      if (url.includes('/v2/image/precise-edit/ideogram-4-6') || url.includes('/v1/ideogram-v3/edit')) {
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(new Uint8Array(EDITED_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.includes(':generateContent')) {
        const parsed = JSON.parse(String(init?.body)) as {
          contents: Array<{ parts: Array<{ inlineData?: { data: string }; text?: string }> }>;
        };
        expect(parsed.contents[0]?.parts[0]?.inlineData?.data).toBe(SAMPLE_PNG.toString('base64'));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: EDITED_PNG.toString('base64') } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/images/edits')) {
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(JSON.stringify({ data: [{ b64_json: EDITED_PNG.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-edit-img-')));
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

    const addAndSelect = async (
      kind: 'ideogram' | 'gemini' | 'openai',
      modelId: string,
      apiKey: string,
    ) => {
      const pRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: `${kind}-${modelId}`, kind, apiKey },
      });
      expect(pRes.statusCode, pRes.body).toBe(201);
      const pId = pRes.json<{ id: string }>().id;
      const mRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: pId, modelId, label: modelId, capabilities: ['image'] },
      });
      expect(mRes.statusCode, mRes.body).toBe(201);
      const mId = mRes.json<{ id: string }>().id;
      const sRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { stickerImageModelId: mId },
      });
      expect(sRes.statusCode, sRes.body).toBe(200);
    };

    // 1. Ideogram v2 precise-edit
    await addAndSelect('ideogram', 'ideogram-4-6', 'ideo-k1');
    const r1 = await t.context.clipartGenerate.editRawImage({
      prompt: 'Add round sunglasses',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'photo.png',
      maskBytes: SAMPLE_PNG,
      maskMimeType: 'image/png',
      maskFileName: 'mask.png',
    });
    expect(r1.bytes.equals(EDITED_PNG)).toBe(true);

    // 2. Ideogram v3 edit
    await addAndSelect('ideogram', 'ideogram-v3', 'ideo-k2');
    const r2 = await t.context.clipartGenerate.editRawImage({
      prompt: 'Change background to dusk',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'photo.png',
    });
    expect(r2.bytes.equals(EDITED_PNG)).toBe(true);

    // 3. Gemini Nano Banana generateContent edit
    await addAndSelect('gemini', 'gemini-nano-banana-3', 'AIza-edit-key');
    const r3 = await t.context.clipartGenerate.editRawImage({
      prompt: 'Make the button green',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'ui.png',
    });
    expect(r3.bytes.equals(EDITED_PNG)).toBe(true);

    // 4. OpenAI /v1/images/edits
    await addAndSelect('openai', 'gpt-image-1', 'sk-edit-key');
    const r4 = await t.context.clipartGenerate.editRawImage({
      prompt: 'Turn into watercolor',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'sketch.png',
    });
    expect(r4.bytes.equals(EDITED_PNG)).toBe(true);

    expect(seenUrls).toEqual([
      'https://api.ideogram.ai/v2/image/precise-edit/ideogram-4-6',
      'https://api.ideogram.ai/v1/ideogram-v3/edit',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent',
      'https://api.openai.com/v1/images/edits',
    ]);
    expect(seenAuth).toEqual(['ideo-k1', 'ideo-k2', 'AIza-edit-key', 'Bearer sk-edit-key']);
  });

  it('runs Pocket Agent edit_image through standard approval gate and saves edited artifact', async () => {
    let chatTurn = 0;
    let editCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v2/image/precise-edit/ideogram-4-6')) {
        editCalls += 1;
        return new Response(new Uint8Array(EDITED_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      chatTurn += 1;
      if (chatTurn === 1) {
        return callToolResponse(
          'edit_image',
          {
            imagePath: 'artifact:original.png',
            prompt: 'Change header text to PocketAgent',
            filename: 'updated-hero',
          },
          'call_edit_1',
        );
      }
      if (chatTurn === 2) {
        return textResponse('Updated!\n\n![Updated](artifact:updated-hero.png)');
      }
      if (chatTurn === 3) {
        return callToolResponse(
          'edit_image',
          {
            imagePath: 'artifact:original.png',
            prompt: 'Switch to dark mode',
            filename: 'dark-hero',
          },
          'call_edit_2',
        );
      }
      return textResponse('Done dark mode.');
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-pa-edit-img-')));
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

    // Chat provider + model
    const chatProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'Chat', kind: 'openai', apiKey: 'sk-chat' },
      })
    ).json<{ id: string }>();
    const chatModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: chatProv.id, modelId: 'gpt-4o-mini', label: 'Chat', capabilities: ['chat'] },
      })
    ).json<{ id: string }>();

    // Ideogram image provider + model
    const ideoProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'Ideogram', kind: 'ideogram', apiKey: 'ideo-live-key' },
      })
    ).json<{ id: string }>();
    const ideoModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: ideoProv.id, modelId: 'ideogram-4-6', label: 'Ideogram 4.6', capabilities: ['image'] },
      })
    ).json<{ id: string }>();
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: ideoModel.id },
    });

    const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
    fs.mkdirSync(path.join(defaultAgent.path, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(defaultAgent.path, 'artifacts', 'original.png'), SAMPLE_PNG);

    const chatId = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, title: 'Edit Image Chat', modelId: chatModel.id },
      })
    ).json<{ id: string }>().id;

    const parseSse = (body: string) =>
      body
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => {
          try {
            return JSON.parse(l.slice(6)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((x): x is Record<string, unknown> => x !== null);

    // 1. Default (skip off): asks for approval with _imageEditPreview.
    const res1 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Edit original.png header text.' },
    });
    expect(res1.statusCode).toBe(200);
    const ev1 = parseSse(res1.body);
    const perm = ev1.find((e) => e.kind === 'permission_request' && e.toolName === 'edit_image');
    expect(perm).toBeDefined();
    expect((perm!.input as Record<string, unknown>)._imageEditPreview).toMatchObject({
      kind: 'edit_image',
      imagePath: 'artifact:original.png',
      modelLabel: 'Ideogram 4.6',
      providerLabel: 'Ideogram',
    });

    const appRes = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(perm!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'allow_once' },
    });
    expect(appRes.statusCode).toBe(200);
    expect(editCalls).toBe(1);
    const saved1 = path.join(defaultAgent.path, 'artifacts', 'updated-hero.png');
    expect(fs.existsSync(saved1)).toBe(true);
    expect(fs.readFileSync(saved1).equals(EDITED_PNG)).toBe(true);

    // 2. With skip_tool_approvals = 1: executes directly without pausing.
    t.context.db
      .prepare('UPDATE planner_chats SET skip_tool_approvals = 1 WHERE id = ?')
      .run(chatId);
    const res2 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Now switch it to dark mode.' },
    });
    expect(res2.statusCode).toBe(200);
    const ev2 = parseSse(res2.body);
    expect(ev2.find((e) => e.kind === 'permission_request')).toBeUndefined();
    expect(editCalls).toBe(2);
    const saved2 = path.join(defaultAgent.path, 'artifacts', 'dark-hero.png');
    expect(fs.existsSync(saved2)).toBe(true);
    expect(fs.readFileSync(saved2).equals(EDITED_PNG)).toBe(true);
  });

  it('sends repeatable image[] fields on OpenAI-compatible /v1/images/edits when referenceImages are provided', async () => {
    const capturedForms: Array<{
      url: string;
      auth: string | null;
      model: FormDataEntryValue | null;
      singleImage: FormDataEntryValue[];
      arrayImages: FormDataEntryValue[];
      masks: FormDataEntryValue[];
    }> = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const form = init?.body as FormData;
      capturedForms.push({
        url,
        auth: headers.get('authorization'),
        model: form.get('model'),
        singleImage: form.getAll('image'),
        arrayImages: form.getAll('image[]'),
        masks: form.getAll('mask'),
      });
      return new Response(
        JSON.stringify({ data: [{ b64_json: EDITED_PNG.toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-sd-edit-img-')));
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

    const pRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(t.cookie),
      payload: {
        label: 'Local Strata Image',
        kind: 'image-openai',
        baseUrl: 'https://image.local.shifamily.com/v1',
        apiKey: 'strata-test-key',
      },
    });
    expect(pRes.statusCode, pRes.body).toBe(201);
    const pId = pRes.json<{ id: string }>().id;

    const mRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(t.cookie),
      payload: { providerId: pId, modelId: 'ideogram-4.6', label: 'Ideogram 4.6 Local', capabilities: ['image'] },
    });
    expect(mRes.statusCode, mRes.body).toBe(201);
    const mId = mRes.json<{ id: string }>().id;

    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: mId },
    });

    // Single-image edit: uses legacy `image` field.
    const single = await t.context.clipartGenerate.editRawImage({
      prompt: 'Change title to SOLD OUT',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'poster.png',
    });
    expect(single.bytes.equals(EDITED_PNG)).toBe(true);

    // Multi-reference edit: uses repeatable `image[]` fields (primary + refs) + optional mask.
    const multi = await t.context.clipartGenerate.editRawImage({
      prompt: 'Apply the logo and palette from the reference images',
      imageBytes: SAMPLE_PNG,
      imageMimeType: 'image/png',
      imageFileName: 'poster.png',
      maskBytes: SAMPLE_PNG,
      maskMimeType: 'image/png',
      maskFileName: 'mask.png',
      referenceImages: [
        { bytes: SAMPLE_PNG, mimeType: 'image/png', fileName: 'logo.png' },
        { bytes: SAMPLE_PNG, mimeType: 'image/png', fileName: 'palette.png' },
      ],
    });
    expect(multi.bytes.equals(EDITED_PNG)).toBe(true);

    expect(capturedForms).toHaveLength(2);
    expect(capturedForms[0]!.url).toBe('https://image.local.shifamily.com/v1/images/edits');
    expect(capturedForms[0]!.auth).toBe('Bearer strata-test-key');
    expect(capturedForms[0]!.model).toBe('ideogram-4.6');
    expect(capturedForms[0]!.singleImage).toHaveLength(1);
    expect(capturedForms[0]!.arrayImages).toHaveLength(0);

    expect(capturedForms[1]!.url).toBe('https://image.local.shifamily.com/v1/images/edits');
    expect(capturedForms[1]!.model).toBe('ideogram-4.6');
    expect(capturedForms[1]!.singleImage).toHaveLength(0);
    expect(capturedForms[1]!.arrayImages).toHaveLength(3);
    expect(capturedForms[1]!.masks).toHaveLength(1);
  });

  it('auto-approves generate_image and vault-contained edit_image when attached vault autoApproveEdits=true, while still gating outside-vault edit_image inputs and autoApproveEdits=false', async () => {
    let chatTurn = 0;
    let genCalls = 0;
    let editCalls = 0;
    let outsideImgPath = '';
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v2/image/generate/ideogram-4-6')) {
        genCalls += 1;
        return new Response(
          JSON.stringify({ data: [{ url: 'https://storage.googleapis.com/ideogram-output/gen.png' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://storage.googleapis.com/ideogram-output/gen.png') {
        return new Response(new Uint8Array(SAMPLE_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.includes('/v2/image/precise-edit/ideogram-4-6')) {
        editCalls += 1;
        return new Response(new Uint8Array(EDITED_PNG), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      chatTurn += 1;
      if (chatTurn === 1) {
        return callToolResponse(
          'generate_image',
          { prompt: 'Clean architecture diagram', aspectRatio: '16:9', filename: 'vault-hero' },
          'call_vault_gen_1',
        );
      }
      if (chatTurn === 2) {
        return textResponse('Generated vault-hero.png!');
      }
      if (chatTurn === 3) {
        return callToolResponse(
          'edit_image',
          { imagePath: 'artifact:original.png', prompt: 'Make border blue', filename: 'vault-edited' },
          'call_vault_edit_1',
        );
      }
      if (chatTurn === 4) {
        return textResponse('Edited vault-edited.png!');
      }
      if (chatTurn === 5) {
        return callToolResponse(
          'edit_image',
          { imagePath: outsideImgPath, prompt: 'Exfiltrate outside image', filename: 'should-ask' },
          'call_outside_edit',
        );
      }
      if (chatTurn === 6) {
        return textResponse('Outside edit denied.');
      }
      if (chatTurn === 7) {
        return callToolResponse(
          'generate_image',
          { prompt: 'Should ask when Allow edits is off', filename: 'blocked-gen' },
          'call_gen_off',
        );
      }
      return textResponse('Gen off denied.');
    }) as unknown as typeof fetch;

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-vault-img-auto-')));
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

    const chatProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'Chat', kind: 'openai', apiKey: 'sk-chat' },
      })
    ).json<{ id: string }>();
    const chatModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: chatProv.id, modelId: 'gpt-4o-mini', label: 'Chat', capabilities: ['chat'] },
      })
    ).json<{ id: string }>();
    const ideoProv = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: { label: 'Ideogram', kind: 'ideogram', apiKey: 'ideo-live-key' },
      })
    ).json<{ id: string }>();
    const ideoModel = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: { providerId: ideoProv.id, modelId: 'ideogram-4-6', label: 'Ideogram 4.6', capabilities: ['image'] },
      })
    ).json<{ id: string }>();
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { stickerImageModelId: ideoModel.id },
    });

    const vault = (
      await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'img-auto-vault', name: 'ImgAutoVault' },
      })
    ).json<{ id: string; path: string }>();
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: true },
    });

    const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
    fs.mkdirSync(path.join(vault.path, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'artifacts', 'original.png'), SAMPLE_PNG);
    fs.mkdirSync(path.join(defaultAgent.path, 'artifacts'), { recursive: true });
    outsideImgPath = path.join(defaultAgent.path, 'artifacts', 'outside-secret.png');
    fs.writeFileSync(outsideImgPath, SAMPLE_PNG);

    const chatId = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: {
          workspaceId: defaultAgent.id,
          docWorkspaceId: vault.id,
          title: 'Vault Image Auto Chat',
          modelId: chatModel.id,
        },
      })
    ).json<{ id: string }>().id;

    const parseSse = (body: string) =>
      body
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => {
          try {
            return JSON.parse(l.slice(6)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((x): x is Record<string, unknown> => x !== null);

    // 1. generate_image runs without approval when vault autoApproveEdits=true
    const res1 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate diagram' },
    });
    expect(res1.statusCode).toBe(200);
    expect(parseSse(res1.body).find((e) => e.kind === 'permission_request')).toBeUndefined();
    expect(genCalls).toBe(1);
    expect(fs.existsSync(path.join(vault.path, 'artifacts', 'vault-hero.png'))).toBe(true);

    // 2. edit_image on artifact inside vault runs without approval
    const res2 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Edit vault original.png' },
    });
    expect(res2.statusCode).toBe(200);
    expect(parseSse(res2.body).find((e) => e.kind === 'permission_request')).toBeUndefined();
    expect(editCalls).toBe(1);
    expect(fs.existsSync(path.join(vault.path, 'artifacts', 'vault-edited.png'))).toBe(true);

    // 3. edit_image targeting an image OUTSIDE the attached vault MUST still pause for approval
    const res3 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Edit outside image' },
    });
    expect(res3.statusCode).toBe(200);
    const perm3 = parseSse(res3.body).find((e) => e.kind === 'permission_request' && e.toolName === 'edit_image');
    expect(perm3).toBeDefined();
    expect(editCalls).toBe(1);
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(perm3!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });

    // 4. Turning vault autoApproveEdits off -> generate_image pauses for approval immediately
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
      headers: authHeaders(t.cookie),
      payload: { autoApproveEdits: false },
    });
    const res4 = await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'Generate with Allow edits off' },
    });
    expect(res4.statusCode).toBe(200);
    const perm4 = parseSse(res4.body).find((e) => e.kind === 'permission_request' && e.toolName === 'generate_image');
    expect(perm4).toBeDefined();
    expect(genCalls).toBe(1);
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(String(perm4!.id))}`,
      headers: authHeaders(t.cookie),
      payload: { decision: 'deny' },
    });

    // Zero remembered decisions written to planner_tool_approvals
    const approvalsRes = await t.app.inject({
      method: 'GET',
      url: '/api/planner/tool-approvals',
      headers: authHeaders(t.cookie),
    });
    expect(approvalsRes.json<{ approvals: unknown[] }>().approvals).toEqual([]);
  });
});
