import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEEPSEEK_DEFAULTS,
  customClaudeProviderId,
  isCustomClaudeProviderId,
} from '@pocketagent/protocol';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';
import {
  SECRET_KEY_BYTES,
  decryptSecret,
  encryptSecret,
  parseSettingsEncKey,
} from '../src/crypto/secret-box.js';
import { CustomClaudeProviderStore } from '../src/agents/custom-providers-store.js';
import { createDefaultRegistry } from '../src/agents/registry.js';
import { openDatabase, readSetting, type Db } from '../src/db/index.js';
import { resolveStructuredStartModelAndEffort } from '../src/sessions/manager.js';

/**
 * PA-28: the two compiled-in Claude Code provider variants (PA-19) became a
 * user-managed, DB-backed list with API keys encrypted at rest.
 *
 * Four things here are load-bearing and are what these tests actually protect:
 * the key never comes back out over HTTP; a mutation reaches the *live*
 * `AgentRegistry` in the same request, since "no restart needed" is the whole
 * ticket; `allowUnattended` is the only thing that lifts the cron/webhook
 * block, in both directions; and an operator upgrading from `.env` does not
 * silently lose a working provider.
 */

const ENC_KEY = crypto.randomBytes(SECRET_KEY_BYTES).toString('base64');

// ---------------------------------------------------------------------------
// secret-box
// ---------------------------------------------------------------------------

describe('secret-box', () => {
  const key = Buffer.from(ENC_KEY, 'base64');

  it('round-trips, and never produces the same ciphertext twice', () => {
    const a = encryptSecret('sk-secret', key);
    const b = encryptSecret('sk-secret', key);
    expect(decryptSecret(a, key)).toBe('sk-secret');
    expect(decryptSecret(b, key)).toBe('sk-secret');
    // A fresh IV per call. Reusing one under a single key is the one
    // catastrophic misuse of GCM, so a deterministic ciphertext here would be
    // the symptom of exactly that bug.
    expect(a).not.toBe(b);
    expect(a).not.toContain('sk-secret');
  });

  it('refuses a tampered payload rather than returning partial plaintext', () => {
    const raw = Buffer.from(encryptSecret('sk-secret', key), 'base64');
    // Flip a bit in the ciphertext body, past the iv and the tag.
    const tampered = Buffer.from(raw);
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0x01;
    expect(() => decryptSecret(tampered.toString('base64'), key)).toThrow();
  });

  it('refuses a wrong key', () => {
    const other = crypto.randomBytes(SECRET_KEY_BYTES);
    expect(() => decryptSecret(encryptSecret('sk-secret', key), other)).toThrow();
  });

  it('refuses a truncated payload', () => {
    expect(() => decryptSecret('AAAA', key)).toThrow(/truncated/i);
  });

  it('treats an unset key as "feature off", but a wrong-sized one as an error', () => {
    // Unset must not fail a boot: an existing deployment upgrading has never
    // generated one, and taking the server down for it would be worse than
    // turning the feature off.
    expect(parseSettingsEncKey(undefined)).toBeUndefined();
    expect(parseSettingsEncKey('   ')).toBeUndefined();
    // Set-but-wrong is a typo, and silently disabling a feature the operator
    // believes they just enabled is the failure mode worth being loud about.
    expect(() => parseSettingsEncKey('c2hvcnQ=')).toThrow(/32/);
    expect(parseSettingsEncKey(ENC_KEY)?.length).toBe(SECRET_KEY_BYTES);
  });
});

// ---------------------------------------------------------------------------
// routes + live registry
// ---------------------------------------------------------------------------

describe('custom Claude provider routes', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const valid = (over: Record<string, unknown> = {}) => ({
    name: 'House Gateway',
    providerKind: 'claude-compatible',
    baseUrl: 'https://gw.internal/anthropic',
    apiKey: 'sk-house-key',
    models: ['gw-large', 'gw-small'],
    defaultModel: 'gw-large',
    smallModel: 'gw-small',
    ...over,
  });

  const post = (payload: unknown) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload,
    });

  const get = (url: string) =>
    ctx.app.inject({ method: 'GET', url, headers: authHeaders(ctx.cookie) });

  async function create(over: Record<string, unknown> = {}): Promise<string> {
    const res = await post(valid(over));
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }

  it('creates a provider in the reserved id namespace', async () => {
    const id = await create();
    expect(isCustomClaudeProviderId(id)).toBe(true);
    // Slugged from the name for legibility in a log or a session row, with
    // random hex so two providers can share a display name.
    expect(id).toMatch(/^custom-claude:house-gateway-[0-9a-f]{8}$/);
  });

  it('never returns the API key, in any shape, from any route', async () => {
    const id = await create();
    const bodies = [
      (await post(valid({ name: 'Second' }))).body,
      (await get('/api/custom-claude-providers')).body,
      (
        await ctx.app.inject({
          method: 'PATCH',
          url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
          headers: authHeaders(ctx.cookie),
          payload: { name: 'Renamed' },
        })
      ).body,
    ];
    for (const body of bodies) {
      expect(body).not.toContain('sk-house-key');
      expect(body).not.toContain('apiKey');
      expect(body).not.toContain('ciphertext');
    }
  });

  it('stores the key encrypted, not in the clear', async () => {
    const id = await create();
    const row = ctx.db
      .prepare('SELECT api_key_ciphertext FROM custom_claude_providers WHERE id = ?')
      .get(id) as { api_key_ciphertext: string };
    expect(row.api_key_ciphertext).not.toContain('sk-house-key');
    // …and it is genuinely the same key, not a hash: the server has to hand the
    // plaintext to a child process as `ANTHROPIC_AUTH_TOKEN`.
    expect(decryptSecret(row.api_key_ciphertext, Buffer.from(ENC_KEY, 'base64'))).toBe(
      'sk-house-key',
    );
  });

  it('reaches the live agent roster in the same request, with no restart', async () => {
    const id = await create();
    const agents = (await get('/api/agents')).json().agents as {
      id: string;
      displayName: string;
      staticModels: { value: string }[];
      providerDisclosure: string | null;
    }[];
    const agent = agents.find((a) => a.id === id);
    expect(agent?.displayName).toBe('House Gateway');
    // The declared catalog replaces (never merges with) whatever the CLI would
    // report, since Claude Code answers with Anthropic's ids regardless of
    // `ANTHROPIC_BASE_URL`.
    expect(agent?.staticModels.map((m) => m.value)).toEqual(['gw-large', 'gw-small']);
    expect(agent?.providerDisclosure).toContain('House Gateway');

    // Registered right after stock `claude`, never before it: `ComposerPage`
    // defaults to the first available agent.
    const ids = agents.map((a) => a.id);
    expect(ids.indexOf('claude')).toBe(0);
    expect(ids.indexOf(id)).toBe(1);
  });

  it('defaults supportsEffort to true, and reflects it on staticModels in agent roster', async () => {
    const id = await create();
    const providers = (await get('/api/custom-claude-providers')).json().providers;
    expect(providers[0].supportsEffort).toBe(true);

    const agent = ctx.context.agents.get(id);
    expect(agent?.staticModels?.every((m) => m.supportsEffort)).toBe(true);
    expect(agent?.staticModels?.[0]?.supportedEffortLevels).toEqual(['low', 'medium', 'high', 'xhigh']);

    // Can be disabled via PATCH
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { supportsEffort: false },
    });
    const updatedAgent = ctx.context.agents.get(id);
    expect(updatedAgent?.staticModels?.every((m) => !m.supportsEffort)).toBe(true);
    expect(updatedAgent?.staticModels?.[0]?.supportedEffortLevels).toEqual([]);
  });

  it('drops out of the roster the moment it is deleted', async () => {
    const id = await create();
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
      headers: authHeaders(ctx.cookie),
    });
    expect(del.statusCode).toBe(204);
    expect(ctx.context.agents.get(id)).toBeUndefined();
    expect((await get('/api/custom-claude-providers')).json().providers).toHaveLength(0);
    expect((await get('/api/agents')).json().agents.map((a: { id: string }) => a.id)).not.toContain(
      id,
    );
  });

  it('keeps the stored key when an edit leaves the field blank', async () => {
    const id = await create();
    for (const payload of [{ name: 'A' }, { name: 'B', apiKey: '' }, { name: 'C', apiKey: '  ' }]) {
      const res = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
        headers: authHeaders(ctx.cookie),
        payload,
      });
      expect(res.statusCode, res.body).toBe(200);
      // The editor's password field starts empty because there is no reveal
      // endpoint to fill it from, so blank must never mean "clear it".
      const row = ctx.db
        .prepare('SELECT api_key_ciphertext FROM custom_claude_providers WHERE id = ?')
        .get(id) as { api_key_ciphertext: string };
      expect(decryptSecret(row.api_key_ciphertext, Buffer.from(ENC_KEY, 'base64'))).toBe(
        'sk-house-key',
      );
    }
  });

  it('re-encrypts, and re-registers, when a new key is supplied', async () => {
    const id = await create();
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { apiKey: 'sk-rotated' },
    });
    expect(res.statusCode, res.body).toBe(200);
    const env = ctx.context.agents.get(id)?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 }).env;
    expect(env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-rotated');
  });

  it('points the CLI at the configured endpoint and models', async () => {
    const id = await create();
    const env = ctx.context.agents.get(id)?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 }).env;
    expect(env?.ANTHROPIC_BASE_URL).toBe('https://gw.internal/anthropic');
    expect(env?.ANTHROPIC_MODEL).toBe('gw-large');
    expect(env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('gw-small');
    // An operator's own exported Anthropic key must not change how this behaves.
    expect(env?.ANTHROPIC_API_KEY).toBe('');
  });

  it('refuses a default or small model that is not in the list', async () => {
    expect((await post(valid({ defaultModel: 'not-listed' }))).statusCode).toBe(400);
    expect((await post(valid({ smallModel: 'not-listed' }))).statusCode).toBe(400);
  });

  it('refuses a base URL that is not an absolute http(s) URL', async () => {
    for (const baseUrl of ['gw.internal', 'ftp://gw.internal', 'not a url']) {
      expect((await post(valid({ baseUrl }))).statusCode, baseUrl).toBe(400);
    }
  });

  it('strips a trailing slash, which a gateway can 404 on', async () => {
    // Claude Code appends its own `/v1/messages`, so a stored trailing slash
    // produces a double one and the failure reads as an auth error a long way
    // from its cause.
    const id = await create({ baseUrl: 'https://gw.internal/anthropic/' });
    expect((await get('/api/custom-claude-providers')).json().providers[0].baseUrl).toBe(
      'https://gw.internal/anthropic',
    );
    expect(
      ctx.context.agents.get(id)?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 }).env
        ?.ANTHROPIC_BASE_URL,
    ).toBe('https://gw.internal/anthropic');
  });

  it('requires a key on create, and rejects an empty model list', async () => {
    expect((await post(valid({ apiKey: '' }))).statusCode).toBe(400);
    expect((await post(valid({ models: [] }))).statusCode).toBe(400);
  });

  it('refuses a name whose slug collides with a built-in coding agent id', async () => {
    // `resolveLabelOverrides` matches a custom provider by a plain slug of its
    // name (e.g. `agent:claude-code-local`) once no literal coding agent id
    // claimed the label first — so a provider named exactly like one would be
    // permanently unreachable by its own name, silently deferring to the
    // built-in agent every time. Caught here instead of surfacing later as
    // "my webhook label isn't picking my provider".
    for (const name of ['agy', 'Agy', 'codex', 'claude']) {
      const res = await post(valid({ name }));
      expect(res.statusCode, name).toBe(400);
    }
  });

  it('refuses a name that would slug into the pocket-/custom- label namespaces', async () => {
    for (const name of ['Pocket Release Notes', 'Custom Gateway']) {
      const res = await post(valid({ name }));
      expect(res.statusCode, name).toBe(400);
    }
  });

  it('lets a rename keep its own current name', async () => {
    const id = await create({ name: 'House Gateway' });
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { name: 'House Gateway' },
    });
    expect(res.statusCode, res.body).toBe(200);
  });


  it('404s an unknown id on both PATCH and DELETE', async () => {
    const missing = customClaudeProviderId('nope-00000000');
    for (const method of ['PATCH', 'DELETE'] as const) {
      const res = await ctx.app.inject({
        method,
        url: `/api/custom-claude-providers/${encodeURIComponent(missing)}`,
        headers: authHeaders(ctx.cookie),
        payload: { name: 'x' },
      });
      expect(res.statusCode).toBe(404);
    }
  });

  it('is closed to an unauthenticated caller like every other management route', async () => {
    for (const [method, url] of [
      ['GET', '/api/custom-claude-providers'],
      ['POST', '/api/custom-claude-providers'],
    ] as const) {
      const res = await ctx.app.inject({ method, url, payload: valid() });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('survives a restart with the same key, and stays usable', async () => {
    const db: Db = openDatabase(':memory:');
    const first = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY }, db);
    let id = '';
    try {
      const res = await first.app.inject({
        method: 'POST',
        url: '/api/custom-claude-providers',
        headers: authHeaders(first.cookie),
        payload: valid(),
      });
      id = res.json().id as string;
    } finally {
      await first.cleanup();
    }

    const second = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY }, db);
    try {
      // Hydrated into the registry at construction, before anything else in
      // `buildApp` reads the roster.
      const env = second.context.agents
        .get(id)
        ?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 }).env;
      expect(env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-house-key');
    } finally {
      await second.cleanup();
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// the attended-use gate — PA-24's half of the ticket
// ---------------------------------------------------------------------------

describe('allowUnattended is the only thing that lifts the cron/webhook block', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  async function provider(allowUnattended: boolean): Promise<string> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: allowUnattended ? 'Unattended GW' : 'Attended GW',
        providerKind: 'claude-compatible',
        baseUrl: 'https://gw.internal/anthropic',
        apiKey: 'sk-house-key',
        models: ['gw-large'],
        defaultModel: 'gw-large',
        allowUnattended,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }

  const createCronJob = (agent: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Nightly review',
        cwd: ctx.projectDir,
        agent,
        prompt: 'Review yesterday’s commits.',
        preset: { every: 'day', hour: 3, minute: 0 },
        timeZone: 'UTC',
      },
    });

  const createWebhook = (agent: string, slug: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Triage new bugs',
        slug,
        cwd: ctx.projectDir,
        agent,
        config: { type: 'jira', filter: {} },
      },
    });

  it('refuses a cron job and a webhook while the toggle is off', async () => {
    // The PA-19 behaviour, unchanged: a repository shipped to a third party on
    // a timer or on a stranger's Jira edit is its own decision.
    const id = await provider(false);
    const cron = await createCronJob(id);
    expect(cron.statusCode).toBe(400);
    expect(cron.json().error.message).toMatch(/third-party provider/);

    const hook = await createWebhook(id, 'attended-hook');
    expect(hook.statusCode).toBe(400);
    expect(hook.json().error.message).toMatch(/third-party provider/);
  });

  it('allows both once the provider opts in', async () => {
    const id = await provider(true);
    expect((await createCronJob(id)).statusCode, 'cron').toBe(201);
    expect((await createWebhook(id, 'unattended-hook')).statusCode, 'webhook').toBe(201);
  });

  it('re-tightens the moment the toggle goes back off, with no restart', async () => {
    const id = await provider(true);
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${encodeURIComponent(id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { allowUnattended: false },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect((await createCronJob(id)).statusCode).toBe(400);
  });

  it('surfaces the flag on the provider row, not just at creation', async () => {
    await provider(true);
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
    });
    expect(res.json().providers[0].allowUnattended).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// no encryption key configured
// ---------------------------------------------------------------------------

describe('with no POCKETAGENT_SETTINGS_ENC_KEY', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('boots, and says the feature is off rather than failing', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ providers: [], encryptionAvailable: false });
  });

  it('refuses a create with a message naming the variable to set', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'p',
        providerKind: 'claude-compatible',
        baseUrl: 'https://gw.internal',
        apiKey: 'sk-x',
        models: ['m'],
        defaultModel: 'm',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/POCKETAGENT_SETTINGS_ENC_KEY/);
  });
});

// ---------------------------------------------------------------------------
// the one-time legacy import
// ---------------------------------------------------------------------------

describe('the one-time import of the PA-19 env vars', () => {
  const silentLogger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    // `FastifyBaseLogger` is structurally larger than this; the store only
    // calls these three.
  } as never;

  function makeStore(db: Db, encKey: Buffer | undefined): CustomClaudeProviderStore {
    return new CustomClaudeProviderStore({
      db,
      registry: createDefaultRegistry({
        shell: '/bin/bash',
        claudeBin: 'claude',
        agyBin: 'agy',
        opencodeBin: 'opencode',
        codexBin: 'codex',
        piBin: 'pi',
      }),
      encKey,
      logger: silentLogger,
    });
  }

  it('imports a configured DeepSeek variant, once, with its old defaults', () => {
    const db = openDatabase(':memory:');
    try {
      const store = makeStore(db, Buffer.from(ENC_KEY, 'base64'));
      expect(store.migrateLegacyEnvProviders({ POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy' })).toBe(
        1,
      );
      const [imported] = store.list();
      expect(imported?.id).toBe(customClaudeProviderId('deepseek'));
      expect(imported?.baseUrl).toBe(DEEPSEEK_DEFAULTS.baseUrl);
      expect(imported?.defaultModel).toBe(DEEPSEEK_DEFAULTS.defaultModel);
      expect(imported?.smallModel).toBe(DEEPSEEK_DEFAULTS.smallModel);
      expect(imported?.models).toEqual([...DEEPSEEK_DEFAULTS.models]);
      // Never inherited: PA-19 had it off, and an operator who wants an
      // imported provider on a timer has to say so in Settings.
      expect(imported?.allowUnattended).toBe(false);

      // Second call is a no-op — the flag, not "the table is empty", so an
      // operator who deletes the imported row does not get it resurrected.
      expect(store.migrateLegacyEnvProviders({ POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy' })).toBe(
        0,
      );
      store.remove(customClaudeProviderId('deepseek'));
      expect(store.migrateLegacyEnvProviders({ POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy' })).toBe(
        0,
      );
    } finally {
      db.close();
    }
  });

  it('carries the key across, encrypted, so the provider actually works', () => {
    const db = openDatabase(':memory:');
    try {
      const key = Buffer.from(ENC_KEY, 'base64');
      makeStore(db, key).migrateLegacyEnvProviders({
        POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy',
        POCKETAGENT_DEEPSEEK_MODEL: 'deepseek-v4-flash',
      });
      const row = db
        .prepare('SELECT api_key_ciphertext, default_model FROM custom_claude_providers')
        .get() as { api_key_ciphertext: string; default_model: string };
      expect(row.api_key_ciphertext).not.toContain('sk-legacy');
      expect(decryptSecret(row.api_key_ciphertext, key)).toBe('sk-legacy');
      // An explicitly configured model is honoured, not re-defaulted.
      expect(row.default_model).toBe('deepseek-v4-flash');
    } finally {
      db.close();
    }
  });

  it('imports omniroute only when it has both a URL and a model', () => {
    const db = openDatabase(':memory:');
    try {
      const store = makeStore(db, Buffer.from(ENC_KEY, 'base64'));
      // Neither had a default worth guessing — a gateway address and its
      // catalog are per-installation — so a half-configured one is skipped
      // rather than imported as a row that could never work.
      expect(store.migrateLegacyEnvProviders({ POCKETAGENT_OMNIROUTE_API_KEY: 'sk-o' })).toBe(0);
    } finally {
      db.close();
    }

    const db2 = openDatabase(':memory:');
    try {
      const store = makeStore(db2, Buffer.from(ENC_KEY, 'base64'));
      expect(
        store.migrateLegacyEnvProviders({
          POCKETAGENT_OMNIROUTE_API_KEY: 'sk-o',
          POCKETAGENT_OMNIROUTE_BASE_URL: 'https://omniroute.internal',
          POCKETAGENT_OMNIROUTE_MODEL: 'deepseek-v4-pro',
        }),
      ).toBe(1);
      const [imported] = store.list();
      expect(imported?.id).toBe(customClaudeProviderId('omniroute'));
      // The model slots must appear in the catalog, or the imported row would
      // fail its own validation on the first edit.
      expect(imported?.models).toContain('deepseek-v4-pro');
    } finally {
      db2.close();
    }
  });

  it('does nothing at all when no legacy variable is set', () => {
    const db = openDatabase(':memory:');
    try {
      const store = makeStore(db, Buffer.from(ENC_KEY, 'base64'));
      expect(store.migrateLegacyEnvProviders({})).toBe(0);
      // And the flag is *not* consumed, so a later boot with the variables set
      // still imports them.
      expect(readSetting(db, 'legacy_claude_providers_migrated')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('defers, without consuming the one-shot, when there is no key to encrypt with', () => {
    const db = openDatabase(':memory:');
    try {
      expect(
        makeStore(db, undefined).migrateLegacyEnvProviders({
          POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy',
        }),
      ).toBe(0);
      expect(readSetting(db, 'legacy_claude_providers_migrated')).toBeNull();

      // Once a key exists, the import happens on that boot instead.
      expect(
        makeStore(db, Buffer.from(ENC_KEY, 'base64')).migrateLegacyEnvProviders({
          POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy',
        }),
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it('lists but cannot use a row whose key it cannot decrypt', () => {
    const db = openDatabase(':memory:');
    try {
      makeStore(db, Buffer.from(ENC_KEY, 'base64')).migrateLegacyEnvProviders({
        POCKETAGENT_DEEPSEEK_API_KEY: 'sk-legacy',
      });

      // A rotated or wrong key must not stop the server booting, and the honest
      // presentation is a provider that is listed but greyed out rather than
      // one that has silently vanished while its row is plainly still there.
      const wrongKey = crypto.randomBytes(SECRET_KEY_BYTES);
      const registry = createDefaultRegistry({
        shell: '/bin/bash',
        claudeBin: 'claude',
        agyBin: 'agy',
        opencodeBin: 'opencode',
        codexBin: 'codex',
        piBin: 'pi',
      });
      const store = new CustomClaudeProviderStore({
        db,
        registry,
        encKey: wrongKey,
        logger: silentLogger,
      });
      expect(store.list()).toHaveLength(1);
      const adapter = registry.get(customClaudeProviderId('deepseek'));
      expect(adapter).toBeDefined();
      expect(adapter?.isAvailable?.()).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('PA-154: Custom Claude linked to Anthropic-enabled Providers & Models entries', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it('never answers "At least one model id is required" for a linked provider whose catalog is empty', async () => {
    const dsRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(ctx.cookie),
      payload: { label: 'DeepSeek', kind: 'deepseek', apiKey: 'sk-deepseek-shared' },
    });
    const ds = dsRes.json();

    // Linking to a provider with no models falls back to the request's own list
    // (it used to throw before the fallback was reachable).
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Claude Code (DeepSeek)',
        providerId: ds.id,
        models: ['deepseek-v4-pro'],
        defaultModel: 'deepseek-v4-pro',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);

    // Adding then removing the provider's only model re-syncs a linked agent; an
    // empty catalog must keep the agent's list, not 500 the catalog mutation.
    const mRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(ctx.cookie),
      payload: { providerId: ds.id, modelId: 'deepseek-v4-pro', label: 'Pro' },
    });
    expect(mRes.statusCode, mRes.body).toBe(201);
    const delRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/planner/models/${encodeURIComponent(mRes.json().id)}`,
      headers: authHeaders(ctx.cookie),
    });
    expect(delRes.statusCode, delRes.body).toBe(204);
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
    });
    expect(list.json().providers[0].models).toEqual(['deepseek-v4-pro']);
  });

  it('creates a Custom Claude entry referencing an Anthropic-enabled providerId, derives its Anthropic URL, key, and models, and syncs on provider/model updates', async () => {
    // 1. Create a DeepSeek provider (both openai and anthropic enabled by default) and add models.
    const dsRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        label: 'DeepSeek',
        kind: 'deepseek',
        apiKey: 'sk-deepseek-shared',
      },
    });
    expect(dsRes.statusCode).toBe(201);
    const dsProvider = dsRes.json();

    for (const [modelId, label] of [
      ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
      ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
    ] as const) {
      const mRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(ctx.cookie),
        payload: { providerId: dsProvider.id, modelId, label },
      });
      expect(mRes.statusCode).toBe(201);
    }

    // 2. Create a Custom Claude entry by passing only name + providerId + defaultModel + smallModel.
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Claude Code (DeepSeek)',
        providerId: dsProvider.id,
        defaultModel: 'deepseek-v4-pro',
        smallModel: 'deepseek-v4-flash',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json();
    expect(created).toMatchObject({
      name: 'Claude Code (DeepSeek)',
      providerId: dsProvider.id,
      providerKind: 'deepseek',
      baseUrl: 'https://api.deepseek.com/anthropic',
      models: ['deepseek-v4-pro', 'deepseek-v4-flash'],
      defaultModel: 'deepseek-v4-pro',
      smallModel: 'deepseek-v4-flash',
    });

    const adapter = ctx.context.agents.get(created.id);
    expect(adapter).toBeDefined();
    expect(adapter?.staticModels?.map((m) => m.value)).toEqual([
      'deepseek-v4-pro',
      'deepseek-v4-flash',
    ]);
    const cmd = adapter?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 });
    expect(cmd?.env?.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic');
    expect(cmd?.env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-deepseek-shared');
    expect(cmd?.env?.ANTHROPIC_MODEL).toBe('deepseek-v4-pro');
    expect(cmd?.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('deepseek-v4-flash');

    // 3. Adding a model and rotating the API key on the linked provider syncs to Custom Claude automatically.
    await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/models',
      headers: authHeaders(ctx.cookie),
      payload: {
        providerId: dsProvider.id,
        modelId: 'deepseek-r2',
        label: 'DeepSeek R2',
      },
    });
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/planner/providers/${encodeURIComponent(dsProvider.id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { apiKey: 'sk-deepseek-rotated' },
    });

    const syncedAdapter = ctx.context.agents.get(created.id);
    expect(syncedAdapter?.staticModels?.map((m) => m.value)).toEqual([
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-r2',
    ]);
    const syncedCmd = syncedAdapter?.buildCommand({ cwd: '/tmp', cols: 80, rows: 24 });
    expect(syncedCmd?.env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-deepseek-rotated');

    // 4. Rejects linking to a provider that does NOT have the Anthropic endpoint enabled.
    const openaiOnlyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        label: 'Local vLLM',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiKey: 'sk-vllm',
        endpoints: ['openai'],
      },
    });
    const openaiOnlyProvider = openaiOnlyRes.json();

    const rejectedRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Claude on vLLM',
        providerId: openaiOnlyProvider.id,
        defaultModel: 'qwen',
      },
    });
    expect(rejectedRes.statusCode).toBe(400);
    expect(rejectedRes.json().error.message).toMatch(/Anthropic endpoint/i);
  });

  it('surfaces configured defaultModel on GET /api/agents and honors explicit defaultModel edits', async () => {
    const omniRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/planner/providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        label: 'Omniroute',
        kind: 'openai-compatible',
        baseUrl: 'https://omniroute.example.test/v1',
        apiKey: 'sk-omni',
        endpoints: ['openai', 'anthropic'],
      },
    });
    expect(omniRes.statusCode).toBe(201);
    const omni = omniRes.json();

    // Put a different model first in the catalog to verify GET /api/agents does
    // not fall back to models[0] when no session has run yet.
    for (const [modelId, label] of [
      ['agent-local-medium', 'Local Medium'],
      ['agent-light', 'Light'],
      ['agent-medium', 'Medium'],
    ] as const) {
      const mRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(ctx.cookie),
        payload: { providerId: omni.id, modelId, label },
      });
      expect(mRes.statusCode).toBe(201);
    }

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'claude-code-omni',
        providerId: omni.id,
        defaultModel: 'agent-medium',
        smallModel: 'agent-light',
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json();

    const listAgents = async () => {
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/agents',
        headers: authHeaders(ctx.cookie),
      });
      expect(res.statusCode).toBe(200);
      return (res.json().agents as Array<{ id: string; defaultModel: string | null }>).find(
        (a) => a.id === created.id,
      );
    };

    // Fresh custom Claude provider reports its configured defaultModel, not null.
    expect((await listAgents())?.defaultModel).toBe('agent-medium');

    // A stale cached model not in staticModels falls back to configured defaultModel.
    ctx.context.db
      .prepare('INSERT OR REPLACE INTO agent_defaults (agent_id, model, updated_at) VALUES (?, ?, ?)')
      .run(created.id, 'removed-model', Date.now());
    expect((await listAgents())?.defaultModel).toBe('agent-medium');

    // A valid cached model (e.g. from a prior session) is remembered, until the
    // user explicitly saves a new defaultModel in Custom Claude settings.
    ctx.context.db
      .prepare('INSERT OR REPLACE INTO agent_defaults (agent_id, model, updated_at) VALUES (?, ?, ?)')
      .run(created.id, 'agent-local-medium', Date.now());
    expect((await listAgents())?.defaultModel).toBe('agent-local-medium');

    const patchRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${encodeURIComponent(created.id)}`,
      headers: authHeaders(ctx.cookie),
      payload: { defaultModel: 'agent-light' },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect((await listAgents())?.defaultModel).toBe('agent-light');
  });

  it('drops incompatible source-provider models on cross-provider resume', () => {
    const customAdapter = {
      id: 'custom-claude:omniroute',
      defaultModel: 'agent-medium',
      staticModels: [
        {
          value: 'agent-local-medium',
          displayName: 'agent-local-medium',
          description: '',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high'],
        },
        {
          value: 'agent-medium',
          displayName: 'agent-medium',
          description: '',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high'],
        },
      ],
    };
    const stockClaudeAdapter = {
      id: 'claude',
      staticModels: [],
      defaultModel: undefined,
    };

    // Custom Claude -> stock Claude with stale custom model id: must drop
    // `agent-medium` instead of passing an unknown model to Anthropic.
    expect(
      resolveStructuredStartModelAndEffort({
        adapter: stockClaudeAdapter,
        inputModel: 'agent-medium',
        inputEffort: 'high',
        isResume: true,
        switchingProviderOnResume: true,
        targetDefaults: {
          agent_id: 'claude',
          model: 'opus[1m]',
          effort: 'medium',
          models_json: JSON.stringify([
            {
              value: 'opus[1m]',
              resolvedModel: 'claude-opus-5-5[1m]',
              displayName: 'Opus 5.5 (1M)',
              description: '',
              supportsEffort: true,
              supportedEffortLevels: ['low', 'medium', 'high'],
            },
          ]),
          last_refresh_at: null,
          last_refresh_ok: null,
          last_refresh_error: null,
          last_auth_state: null,
          last_auth_detail: null,
          last_auth_at: null,
          last_install_at: null,
          last_install_ok: null,
          last_install_error: null,
          last_version: null,
          last_latest_version: null,
          last_has_update: 0,
          last_version_at: null,
          updated_at: Date.now(),
        },
      }),
    ).toEqual({ model: 'opus[1m]', effort: 'high' });

    // Custom Claude -> stock Claude with NO cached catalog/defaults at all:
    // drops `agent-medium` and lets stock Claude CLI use its own default.
    expect(
      resolveStructuredStartModelAndEffort({
        adapter: stockClaudeAdapter,
        inputModel: 'agent-medium',
        inputEffort: undefined,
        isResume: true,
        switchingProviderOnResume: true,
        targetDefaults: null,
      }),
    ).toEqual({ model: undefined, effort: undefined });

    // Stock Claude -> custom Claude with stale Anthropic model id: falls back
    // to custom provider's configured defaultModel (`agent-medium`).
    expect(
      resolveStructuredStartModelAndEffort({
        adapter: customAdapter,
        inputModel: 'claude-opus-5-5',
        inputEffort: undefined,
        isResume: true,
        switchingProviderOnResume: true,
        targetDefaults: null,
      }),
    ).toEqual({ model: 'agent-medium', effort: undefined });

    // Stock Claude -> custom Claude with explicit valid custom model id: keeps it.
    expect(
      resolveStructuredStartModelAndEffort({
        adapter: customAdapter,
        inputModel: 'agent-local-medium',
        inputEffort: 'low',
        isResume: true,
        switchingProviderOnResume: true,
        targetDefaults: null,
      }),
    ).toEqual({ model: 'agent-local-medium', effort: 'low' });
  });
});
