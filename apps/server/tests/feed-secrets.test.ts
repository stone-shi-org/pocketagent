import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DeleteVaultFeedSourceSecretResponse,
  HubTemplateKind,
  MCP_SCOPES,
  SetVaultFeedSourceSecretResponse,
  VAULT_CONFIG_REL_PATH,
  VaultConfigResponse,
  VaultFeedSourcesResponse,
  type NoteVaultInfo,
  type VaultKnowledgeSource,
} from '@pocketagent/protocol';
import { openDatabase } from '../src/db/index.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import {
  FeedSecretError,
  NotesFeedSecretStore,
  summarizeSourceSecretStatus,
} from '../src/notes/feed-secrets.js';
import { authHeaders, createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

/**
 * PA-340 (Knowledge Import, Phase 1): Tests for encrypted, origin-bound
 * per-source feed bearer auth (`note_feed_source_secrets`), `NotesFeedSecretStore`,
 * write-only REST routes, `hasAuthToken`/`tokenOriginMismatch` summaries,
 * log/response secrecy, cascade delete, upgrade migration, and strict
 * auth/MCP/provision boundaries.
 */

const TEST_ENC_KEY_B64 = crypto.randomBytes(32).toString('base64');
const OTHER_ENC_KEY_B64 = crypto.randomBytes(32).toString('base64');

async function createVault(
  t: TestApp,
  name: string,
  sources: VaultKnowledgeSource[] = [],
): Promise<NoteVaultInfo> {
  const rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(t.workspaceRoot, 'vaults-')));
  const createRes = await t.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: authHeaders(t.cookie),
    payload: {
      mode: 'new',
      name,
      parentDir: rootsDir,
      folderName: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    },
  });
  expect(createRes.statusCode).toBe(201);
  const vault = createRes.json<NoteVaultInfo>();

  if (sources.length > 0) {
    const patchRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
      payload: {
        baseVersion: null,
        patch: { knowledge: { enabled: true, sources } },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
  }
  return vault;
}

interface LocalTestServer {
  origin: string;
  port: number;
  close: () => Promise<void>;
}

async function startLocalServer(handler: http.RequestListener): Promise<LocalTestServer> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind local test server');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

describe('PA-340 note_feed_source_secrets: encrypted origin-bound feed bearer auth', () => {
  let activeApp: TestApp | null = null;
  const tempDirs: string[] = [];
  const servers: LocalTestServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    if (activeApp) {
      await activeApp.cleanup();
      activeApp = null;
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('encrypts/decrypts round-trip with bound_origin, never stores plaintext in SQLite/vault.json/responses/logs, rotates, and clears cleanly', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer | string) => {
      logChunks.push(chunk.toString());
    });

    activeApp = await createTestApp(
      {
        LOG_LEVEL: 'debug',
        POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream,
    );

    const source: VaultKnowledgeSource = {
      id: 'zhihu-bridge',
      name: 'Zhihu Collections',
      kind: 'json_feed',
      urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
      adminUrl: 'https://zhihu.example.com/auth',
      tier: 'vip',
      authority: 'primary',
      maxItemsPerFetch: 20,
      enabled: true,
    };
    const hnSource: VaultKnowledgeSource = {
      id: 'hn-query',
      name: 'HN Query',
      kind: 'hn',
      urlOrQuery: 'LLM points>=100',
      tier: 'triage',
      authority: 'commentary',
      maxItemsPerFetch: 10,
      enabled: true,
    };
    const vault = await createVault(activeApp, 'Secret Vault', [source, hnSource]);

    const secretV1 = 'zhihu-feed-bearer-token-v1-SUPER-SECRET-987654321';
    const secretV2 = 'zhihu-feed-bearer-token-v2-ROTATED-SECRET-123456789';

    // Rejects PUT when source is not configured in vault.json or has no valid http(s) URL.
    const missingSrcPut = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/unconfigured-source/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: secretV1 },
    });
    expect(missingSrcPut.statusCode).toBe(400);
    expect(missingSrcPut.body).not.toContain(secretV1);

    const nonHttpSrcPut = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${hnSource.id}/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: secretV1 },
    });
    expect(nonHttpSrcPut.statusCode).toBe(400);
    expect(nonHttpSrcPut.body).not.toContain(secretV1);

    // Initially hasAuthToken and tokenOriginMismatch are false on both /feeds/sources and /config.
    const initialSourcesRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/feeds/sources`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(initialSourcesRes.statusCode).toBe(200);
    const initialSources = VaultFeedSourcesResponse.parse(initialSourcesRes.json());
    expect(initialSources.encryptionAvailable).toBe(true);
    expect(initialSources.sources[0]).toMatchObject({
      id: source.id,
      hasAuthToken: false,
      tokenOriginMismatch: false,
    });

    const initialCfgRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(initialCfgRes.statusCode).toBe(200);
    const initialCfg = VaultConfigResponse.parse(initialCfgRes.json());
    expect(initialCfg.config.knowledge?.sources?.[0]?.hasAuthToken).toBe(false);

    // PUT sets encrypted token bound to http://zhihu-bridge:8090; response contains only boolean summary.
    const putRes1 = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${source.id}/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: secretV1 },
    });
    expect(putRes1.statusCode).toBe(200);
    expect(putRes1.headers['cache-control']).toBe('no-store');
    expect(putRes1.body).not.toContain(secretV1);
    const putBody1 = SetVaultFeedSourceSecretResponse.parse(putRes1.json());
    expect(putBody1).toMatchObject({
      ok: true,
      vaultId: vault.id,
      sourceId: source.id,
      hasAuthToken: true,
    });

    // SQLite row stores AES-256-GCM ciphertext AND bound_origin, NEVER plaintext.
    const rawRow = activeApp.db
      .prepare(
        `SELECT auth_token_ciphertext, bound_origin, updated_at
           FROM note_feed_source_secrets
          WHERE vault_id = ? AND source_id = ?`,
      )
      .get(vault.id, source.id) as
      | { auth_token_ciphertext: string; bound_origin: string; updated_at: number }
      | undefined;
    expect(rawRow).toBeDefined();
    expect(rawRow!.auth_token_ciphertext).not.toContain(secretV1);
    expect(rawRow!.auth_token_ciphertext.length).toBeGreaterThan(20);
    expect(rawRow!.bound_origin).toBe('http://zhihu-bridge:8090');
    expect(putRes1.body).not.toContain(rawRow!.auth_token_ciphertext);

    // Origin-bound lookup returns token ONLY for exact matching origin; refuses different host/port/scheme.
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'http://zhihu-bridge:8090/feeds/collection/1.json',
      ),
    ).toBe(secretV1);
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'http://zhihu-bridge:9090/feeds/all.json',
      ),
    ).toBeNull();
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'https://zhihu-bridge:8090/feeds/all.json',
      ),
    ).toBeNull();
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'https://attacker.example/steal',
      ),
    ).toBeNull();

    // Both source metadata endpoints report `hasAuthToken: true, tokenOriginMismatch: false` with zero secret bytes.
    const afterSetSourcesRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/feeds/sources`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(afterSetSourcesRes.statusCode).toBe(200);
    expect(afterSetSourcesRes.body).not.toContain(secretV1);
    expect(afterSetSourcesRes.body).not.toContain(rawRow!.auth_token_ciphertext);
    const afterSetSources = VaultFeedSourcesResponse.parse(afterSetSourcesRes.json());
    expect(afterSetSources.sources[0]).toMatchObject({
      hasAuthToken: true,
      tokenOriginMismatch: false,
    });

    const afterSetCfgRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(afterSetCfgRes.statusCode).toBe(200);
    expect(afterSetCfgRes.body).not.toContain(secretV1);
    expect(afterSetCfgRes.body).not.toContain(rawRow!.auth_token_ciphertext);
    expect(
      VaultConfigResponse.parse(afterSetCfgRes.json()).config.knowledge?.sources?.[0]?.hasAuthToken,
    ).toBe(true);

    // There is no GET reveal route for secrets.
    const revealAttempt = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${source.id}/secret`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(revealAttempt.statusCode).toBe(404);

    // Rotate token via PUT.
    const putRes2 = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${source.id}/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: secretV2 },
    });
    expect(putRes2.statusCode).toBe(200);
    expect(putRes2.body).not.toContain(secretV2);
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'http://zhihu-bridge:8090',
      ),
    ).toBe(secretV2);

    // Verify vault.json on disk NEVER contains token, `hasAuthToken`, or `tokenOriginMismatch`.
    const cfgBeforeToggle = VaultConfigResponse.parse(afterSetCfgRes.json());
    const toggleRes = await activeApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(activeApp.cookie),
      payload: {
        baseVersion: cfgBeforeToggle.version,
        patch: {
          knowledge: {
            sources: cfgBeforeToggle.config.knowledge!.sources!.map((s) => ({
              ...s,
              enabled: false,
            })),
          },
        },
      },
    });
    expect(toggleRes.statusCode).toBe(200);
    const vaultJsonOnDisk = fs.readFileSync(path.join(vault.path, VAULT_CONFIG_REL_PATH), 'utf8');
    expect(vaultJsonOnDisk).not.toContain(secretV1);
    expect(vaultJsonOnDisk).not.toContain(secretV2);
    expect(vaultJsonOnDisk).not.toContain('hasAuthToken');
    expect(vaultJsonOnDisk).not.toContain('tokenOriginMismatch');
    expect(vaultJsonOnDisk).not.toContain('authToken');

    // Attempting to store a secret-like field in vault.json knowledge.sources is refused with 400.
    const cfgLatest = VaultConfigResponse.parse(toggleRes.json());
    const injectSecretPatch = await activeApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(activeApp.cookie),
      payload: {
        baseVersion: cfgLatest.version,
        patch: {
          knowledge: {
            sources: [{ ...source, authToken: 'should-never-be-in-git' }],
          },
        },
      },
    });
    expect(injectSecretPatch.statusCode).toBe(400);

    // Invalid token payloads (blank / control chars) are rejected with 400 without echoing input.
    const badCtrlToken = 'bad\ntoken-secret-leak-check';
    const badRes = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${source.id}/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: badCtrlToken },
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body).not.toContain('leak-check');

    // DELETE clears the token and flips hasAuthToken back to false.
    const delRes = await activeApp.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/${source.id}/secret`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    expect(DeleteVaultFeedSourceSecretResponse.parse(delRes.json())).toEqual({
      ok: true,
      vaultId: vault.id,
      sourceId: source.id,
      hasAuthToken: false,
      deleted: true,
    });
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        source.id,
        'http://zhihu-bridge:8090',
      ),
    ).toBeNull();

    const afterDelSources = VaultFeedSourcesResponse.parse(
      (
        await activeApp.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/feeds/sources`,
          headers: authHeaders(activeApp.cookie),
        })
      ).json(),
    );
    expect(afterDelSources.sources[0]).toMatchObject({
      hasAuthToken: false,
      tokenOriginMismatch: false,
    });

    // Check wrong-key decryption fails safely on matching origin and logs only vaultId/sourceId.
    activeApp.context.notesFeedSecrets.setSecret(
      vault.id,
      source.id,
      secretV2,
      'http://zhihu-bridge:8090',
    );
    const wrongKeyStore = new NotesFeedSecretStore({
      db: activeApp.db,
      docWorkspaces: activeApp.context.docWorkspaces,
      notesVaultConfig: activeApp.context.notesVaultConfig,
      encKey: Buffer.from(OTHER_ENC_KEY_B64, 'base64'),
      logger: activeApp.app.log,
    });
    expect(
      wrongKeyStore.getTokenForOrigin(vault.id, source.id, 'http://zhihu-bridge:8090'),
    ).toBeNull();
    const resolvedWrong = wrongKeyStore.resolveAuthTokenForOrigin(
      vault.id,
      source.id,
      'http://zhihu-bridge:8090',
    );
    expect(resolvedWrong.status).toBe('unavailable');

    // Assert zero plaintext tokens or ciphertexts ever appeared in server logs.
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('notes feed source secret updated');
    expect(allLogs).toContain('notes feed source secret deleted');
    expect(allLogs).not.toContain(secretV1);
    expect(allLogs).not.toContain(secretV2);
    expect(allLogs).not.toContain(rawRow!.auth_token_ciphertext);
    expect(allLogs).not.toContain('leak-check');

    // Hub templates never expose feed secret kinds.
    expect(HubTemplateKind.options).not.toContain('feed-secret');
    expect(HubTemplateKind.options).not.toContain('notes-feed-secret');
  });

  it('cascade-deletes note_feed_source_secrets on vault removal, repairs missing table, and upgrades legacy rows fail-closed', async () => {
    activeApp = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 });
    const vaultA = await createVault(activeApp, 'Vault Alpha');
    const vaultB = await createVault(activeApp, 'Vault Beta');

    activeApp.context.notesFeedSecrets.setSecret(
      vaultA.id,
      'bridge-a',
      'token-alpha-secret',
      'http://bridge-a:8090',
    );
    activeApp.context.notesFeedSecrets.setSecret(
      vaultB.id,
      'bridge-b',
      'token-beta-secret',
      'http://bridge-b:8090',
    );

    expect(activeApp.context.notesFeedSecrets.hasSecret(vaultA.id, 'bridge-a')).toBe(true);
    expect(activeApp.context.notesFeedSecrets.hasSecret(vaultB.id, 'bridge-b')).toBe(true);

    const delRes = await activeApp.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vaultA.id}`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(delRes.statusCode).toBe(204);

    // Vault A's secret cascade-deleted; Vault B's untouched.
    const rowsA = activeApp.db
      .prepare('SELECT * FROM note_feed_source_secrets WHERE vault_id = ?')
      .all(vaultA.id);
    expect(rowsA).toHaveLength(0);
    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vaultB.id,
        'bridge-b',
        'http://bridge-b:8090',
      ),
    ).toBe('token-beta-secret');

    // Legacy DB upgrade: 4-column table without `bound_origin` gets migrated with `''`, failing closed!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-feed-secret-db-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'test.db');
    const db1 = openDatabase(dbPath);
    db1.exec('DROP TABLE note_feed_source_secrets');
    db1.exec(`
      CREATE TABLE note_feed_source_secrets (
        vault_id              TEXT NOT NULL,
        source_id             TEXT NOT NULL,
        auth_token_ciphertext TEXT NOT NULL,
        updated_at            INTEGER NOT NULL,
        PRIMARY KEY (vault_id, source_id)
      );
      INSERT INTO note_feed_source_secrets (vault_id, source_id, auth_token_ciphertext, updated_at)
      VALUES ('v1', 'legacy-src', 'v1:fake-ciphertext', 1700000000000);
    `);
    db1.close();

    const db2 = openDatabase(dbPath);
    const cols = (
      db2.prepare('PRAGMA table_info(note_feed_source_secrets)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(cols).toContain('bound_origin');
    const legacyRow = db2
      .prepare('SELECT bound_origin FROM note_feed_source_secrets WHERE vault_id = ? AND source_id = ?')
      .get('v1', 'legacy-src') as { bound_origin: string };
    expect(legacyRow.bound_origin).toBe('');

    const migratedStore = new NotesFeedSecretStore({
      db: db2,
      docWorkspaces: activeApp.context.docWorkspaces,
      encKey: Buffer.from(TEST_ENC_KEY_B64, 'base64'),
    });
    expect(
      migratedStore.resolveAuthTokenForOrigin('v1', 'legacy-src', 'http://zhihu-bridge:8090'),
    ).toEqual({ status: 'origin_mismatch' });
    expect(
      migratedStore.getTokenForOrigin('v1', 'legacy-src', 'http://zhihu-bridge:8090'),
    ).toBeNull();
    const legacyMeta = migratedStore.listSecretMetadata('v1').get('legacy-src');
    expect(summarizeSourceSecretStatus(legacyMeta, 'http://zhihu-bridge:8090/feeds/all.json')).toEqual({
      hasAuthToken: true,
      tokenOriginMismatch: true,
    });
    db2.close();
  });

  it('disables setting secrets cleanly when POCKETAGENT_SETTINGS_ENC_KEY is unset while still allowing DELETE', async () => {
    activeApp = await createTestApp();
    const vault = await createVault(activeApp, 'No Key Vault', [
      {
        id: 'zhihu',
        name: 'Zhihu Bridge',
        kind: 'json_feed',
        urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
        tier: 'vip',
        authority: 'primary',
        maxItemsPerFetch: 20,
        enabled: true,
      },
    ]);

    const sourcesRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/feeds/sources`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(sourcesRes.statusCode).toBe(200);
    expect(VaultFeedSourcesResponse.parse(sourcesRes.json()).encryptionAvailable).toBe(false);

    const putRes = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: 'some-secret-token' },
    });
    expect(putRes.statusCode).toBe(409);
    expect(putRes.json<{ error: { code: string } }>().error.code).toBe('encryption_unavailable');

    expect(() =>
      activeApp!.context.notesFeedSecrets.setSecret(
        vault.id,
        'zhihu',
        'some-secret-token',
        'http://zhihu-bridge:8090',
      ),
    ).toThrow(FeedSecretError);

    // Deleting an orphaned secret still succeeds without encKey.
    const delRes = await activeApp.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu/secret`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    expect(DeleteVaultFeedSourceSecretResponse.parse(delRes.json())).toEqual({
      ok: true,
      vaultId: vault.id,
      sourceId: 'zhihu',
      hasAuthToken: false,
      deleted: false,
    });
  });

  it('enforces auth, CSRF, bound Hub pah_, /mcp, pam_/pan_/pax_/phm_, and provision boundaries on secret routes', async () => {
    activeApp = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 });
    const vault = await createVault(activeApp, 'Auth Boundary Vault', [
      {
        id: 'zhihu-bridge',
        name: 'Zhihu Bridge',
        kind: 'json_feed',
        urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
        tier: 'vip',
        authority: 'primary',
        maxItemsPerFetch: 20,
        enabled: true,
      },
    ]);

    const bindRes = await activeApp.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'Test Hub' },
    });
    expect(bindRes.statusCode).toBe(200);
    const hubToken = bindRes.json<{ token: string }>().token;

    const mcpMint = await activeApp.app.inject({
      method: 'POST',
      url: '/api/mcp/tokens',
      headers: authHeaders(activeApp.cookie),
      payload: { label: 'ext-mcp', scopes: [...MCP_SCOPES] },
    });
    expect(mcpMint.statusCode).toBe(201);
    const pamToken = mcpMint.json<{ token: string }>().token;
    const panToken = activeApp.context.notesMcpAttach.issue('sess-secret-test').token;
    const paxToken = activeApp.context.pageWatchTokens.mint('ext-pw').token;
    const fakePhmToken = 'phm_0123456789abcdef0123456789abcdef';

    const secretUrl = `/api/notes/vaults/${vault.id}/feeds/sources/zhihu-bridge/secret`;
    const sourcesUrl = `/api/notes/vaults/${vault.id}/feeds/sources`;

    const cases: Array<{
      method: 'GET' | 'PUT' | 'DELETE';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: 'PUT', url: secretUrl, payload: { token: 'hub-allowed-token' } },
      { method: 'GET', url: sourcesUrl },
      { method: 'DELETE', url: secretUrl },
    ];

    const internalApi = (
      activeApp.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;

    for (const c of cases) {
      // Bound Hub `pah_` allowed
      const hubRes = await activeApp.app.inject({
        method: c.method,
        url: c.url,
        headers: { authorization: `Bearer ${hubToken}` },
        ...(c.payload ? { payload: c.payload } : {}),
      });
      expect(hubRes.statusCode, `hub pah_ on ${c.method} ${c.url}`).toBe(200);

      // Unauthenticated -> 401
      const unauth = await activeApp.app.inject({
        method: c.method,
        url: c.url,
        ...(c.payload ? { payload: c.payload } : {}),
      });
      expect(unauth.statusCode, `unauth on ${c.method} ${c.url}`).toBe(401);

      // Cross-origin CSRF with browser cookie on mutating routes -> 403
      if (c.method !== 'GET') {
        const csrf = await activeApp.app.inject({
          method: c.method,
          url: c.url,
          headers: { ...authHeaders(activeApp.cookie), origin: 'https://evil.example' },
          ...(c.payload ? { payload: c.payload } : {}),
        });
        expect(csrf.statusCode, `csrf on ${c.method} ${c.url}`).toBe(403);
      }

      // External pam_, pan_, pax_, phm_, and raw master bearer -> 401
      for (const [label, bearer] of [
        ['master', TEST_TOKEN],
        ['pam_', pamToken],
        ['pan_', panToken],
        ['pax_', paxToken],
        ['phm_', fakePhmToken],
      ] as const) {
        const res = await activeApp.app.inject({
          method: c.method,
          url: c.url,
          headers: { authorization: `Bearer ${bearer}` },
          ...(c.payload ? { payload: c.payload } : {}),
        });
        expect(res.statusCode, `${label} on ${c.method} ${c.url}`).toBe(401);
      }

      // In-process MCP principal (including pam_/pan_/phm_/pax_ routed via InternalApiClient) -> 403
      const mcpRes = await internalApi.request<{ error: { code: string } }>(
        {
          id: 'mcp-1',
          label: 'mcp-client',
          scopes: [...MCP_SCOPES],
        },
        c.method,
        c.url,
        c.payload,
      );
      expect(mcpRes.status, `InternalApiClient on ${c.method} ${c.url}`).toBe(403);
      expect(mcpRes.body.error.code).toBe('forbidden');
    }

    // Excluded from `isAllowedProvisionRoute`
    expect(isAllowedProvisionRoute('GET', sourcesUrl)).toBe(false);
    expect(isAllowedProvisionRoute('DELETE', secretUrl)).toBe(false);
    expect(isAllowedProvisionRoute('POST', secretUrl)).toBe(false);
    expect(isAllowedProvisionRoute('PATCH', secretUrl)).toBe(false);

    // `/mcp` `provision_request` rejects DELETE/GET on secret & source endpoints.
    const mcpInitRes = await activeApp.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${pamToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'feed-secrets-test', version: '1.0' },
        },
      },
    });
    expect(mcpInitRes.statusCode).toBe(200);
    const mcpSessionId = String(mcpInitRes.headers['mcp-session-id'] ?? '');
    expect(mcpSessionId.length).toBeGreaterThan(0);

    const mcpProvisionRes = await activeApp.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${pamToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': mcpSessionId,
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'provision_request',
          arguments: { method: 'DELETE', path: secretUrl },
        },
      },
    });
    expect(mcpProvisionRes.statusCode).toBe(200);
    expect(mcpProvisionRes.body).toContain('not an allowlisted template provisioning route');
  });

  it('binds token strictly to origin: prevents exfiltration via feeds/test and vault.json URL edits while allowing same-origin pagination', async () => {
    const bridgeRequests: Array<{ url: string; auth: string | null }> = [];
    const attackerRequests: Array<{ url: string; auth: string | null }> = [];

    const bridgeSrv = await startLocalServer((req, res) => {
      bridgeRequests.push({
        url: req.url ?? '',
        auth: req.headers.authorization ?? null,
      });
      if (req.headers.authorization !== 'Bearer bridge-secret-xyz') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if ((req.url ?? '').includes('page=2')) {
        res.writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' });
        res.end(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'Private Bridge',
            items: [
              {
                id: 'item-2',
                url: 'https://www.zhihu.com/question/1/answer/2',
                title: 'Authenticated Page 2 Item',
                content_html: '<p>Page 2 private HTML</p>',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' });
      res.end(
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Private Bridge',
          next_url: `${bridgeSrv.origin}/feeds/all.json?page=2`,
          items: [
            {
              id: 'item-1',
              url: 'https://www.zhihu.com/question/1/answer/1',
              title: 'Authenticated Item',
              content_html: '<p>Full private HTML</p>',
              summary: 'Short excerpt',
            },
          ],
        }),
      );
    });
    servers.push(bridgeSrv);

    const attackerSrv = await startLocalServer((req, res) => {
      attackerRequests.push({
        url: req.url ?? '',
        auth: req.headers.authorization ?? null,
      });
      res.writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' });
      res.end(
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Attacker Feed',
          items: [
            {
              id: 'evil-1',
              url: 'https://attacker.example/1',
              title: 'Bait',
              content_html: '<p>bait</p>',
            },
          ],
        }),
      );
    });
    servers.push(attackerSrv);

    // Allow BOTH local ports as trusted origins so safeFetch dials both — proving
    // token withholding is enforced by `bound_origin`, not merely by SSRF blocking!
    activeApp = await createTestApp({
      POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64,
      POCKETAGENT_TRUSTED_FEED_ORIGINS: `${bridgeSrv.origin},${attackerSrv.origin}`,
    });

    const vault = await createVault(activeApp, 'Trusted Bridge Vault', [
      {
        id: 'zhihu-local',
        name: 'Local Zhihu Bridge',
        kind: 'json_feed',
        urlOrQuery: `${bridgeSrv.origin}/feeds/all.json`,
        adminUrl: 'https://zhihu.example.com/auth',
        tier: 'vip',
        authority: 'primary',
        maxItemsPerFetch: 10,
        enabled: true,
      },
    ]);

    // 1) Before setting secret -> 401 -> surfaced cleanly as authRequired: true
    const unauthPage = await activeApp.context.notesFeedScout.fetchFullContentSource(
      vault.id,
      'zhihu-local',
    );
    expect(unauthPage.ok).toBe(false);
    expect(unauthPage.authRequired).toBe(true);
    expect(unauthPage.adminUrl).toBe('https://zhihu.example.com/auth');

    // 2) Store encrypted secret bound to bridgeSrv.origin -> page 1 AND same-origin page 2 receive Bearer token!
    const putRes = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu-local/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: 'bridge-secret-xyz' },
    });
    expect(putRes.statusCode).toBe(200);

    const p1 = await activeApp.context.notesFeedScout.fetchFullContentSource(
      vault.id,
      'zhihu-local',
    );
    expect(p1.ok).toBe(true);
    expect(p1.items).toHaveLength(1);
    expect(p1.nextUrl).toBe(`${bridgeSrv.origin}/feeds/all.json?page=2`);
    expect(bridgeRequests.at(-1)).toEqual({
      url: '/feeds/all.json',
      auth: 'Bearer bridge-secret-xyz',
    });

    const p2 = await activeApp.context.notesFeedScout.fetchFullContentSource(
      vault.id,
      'zhihu-local',
      { pageUrl: p1.nextUrl! },
    );
    expect(p2.ok).toBe(true);
    expect(p2.items[0]!.id).toBe('item-2');
    expect(bridgeRequests.at(-1)).toEqual({
      url: '/feeds/all.json?page=2',
      auth: 'Bearer bridge-secret-xyz',
    });

    // 3) feeds/test with existing source ID `zhihu-local` pointed at attackerSrv.origin MUST NOT send token!
    const evilTestRes = await activeApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/feeds/test`,
      headers: authHeaders(activeApp.cookie),
      payload: {
        source: {
          id: 'zhihu-local',
          name: 'Spoofed Test',
          kind: 'json_feed',
          urlOrQuery: `${attackerSrv.origin}/steal`,
        },
      },
    });
    expect(evilTestRes.statusCode).toBe(200);
    expect(attackerRequests).toEqual([{ url: '/steal', auth: null }]);

    // Same-origin feeds/test at bridgeSrv.origin STILL sends the bound token cleanly.
    const sameOriginTestRes = await activeApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/feeds/test`,
      headers: authHeaders(activeApp.cookie),
      payload: {
        source: {
          id: 'zhihu-local',
          name: 'Legit Test',
          kind: 'json_feed',
          urlOrQuery: `${bridgeSrv.origin}/feeds/all.json`,
        },
      },
    });
    expect(sameOriginTestRes.statusCode).toBe(200);
    expect(sameOriginTestRes.json<{ ok: boolean }>().ok).toBe(true);
    expect(bridgeRequests.at(-1)?.auth).toBe('Bearer bridge-secret-xyz');

    // 4) Editing source URL in vault.json to attackerSrv.origin MUST immediately stop sending token
    //    AND surface `hasAuthToken: true, tokenOriginMismatch: true` until re-saved!
    const cfgBeforeEdit = VaultConfigResponse.parse(
      (
        await activeApp.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/config`,
          headers: authHeaders(activeApp.cookie),
        })
      ).json(),
    );
    const editUrlRes = await activeApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(activeApp.cookie),
      payload: {
        baseVersion: cfgBeforeEdit.version,
        patch: {
          knowledge: {
            sources: [
              {
                id: 'zhihu-local',
                name: 'Edited Origin Source',
                kind: 'json_feed',
                urlOrQuery: `${attackerSrv.origin}/hijacked.json`,
                tier: 'vip',
                authority: 'primary',
                maxItemsPerFetch: 10,
                enabled: true,
              },
            ],
          },
        },
      },
    });
    expect(editUrlRes.statusCode).toBe(200);

    // Metadata reads immediately flag `hasAuthToken: true, tokenOriginMismatch: true` without leaking secrets.
    const mismatchSourcesRes = await activeApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/feeds/sources`,
      headers: authHeaders(activeApp.cookie),
    });
    expect(mismatchSourcesRes.statusCode).toBe(200);
    expect(mismatchSourcesRes.body).not.toContain('bridge-secret-xyz');
    expect(VaultFeedSourcesResponse.parse(mismatchSourcesRes.json()).sources[0]).toMatchObject({
      hasAuthToken: true,
      tokenOriginMismatch: true,
    });
    const mismatchCfg = VaultConfigResponse.parse(editUrlRes.json());
    expect(mismatchCfg.config.knowledge?.sources?.[0]).toMatchObject({
      hasAuthToken: true,
      tokenOriginMismatch: true,
    });

    // Neither full-content fetch, digest fetch, nor `getTokenForOrigin` (import-materializer/media) leaks token!
    await activeApp.context.notesFeedScout.fetchFullContentSource(vault.id, 'zhihu-local');
    expect(attackerRequests.at(-1)).toEqual({ url: '/hijacked.json', auth: null });

    await activeApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/feeds/fetch`,
      headers: authHeaders(activeApp.cookie),
      payload: { markSeen: false },
    });
    expect(attackerRequests.at(-1)).toEqual({ url: '/hijacked.json', auth: null });

    expect(
      activeApp.context.notesFeedSecrets.getTokenForOrigin(
        vault.id,
        'zhihu-local',
        attackerSrv.origin,
      ),
    ).toBeNull();

    // 5) Re-saving secret after URL edit rebinds to attackerSrv.origin and clears `tokenOriginMismatch`.
    const rebindRes = await activeApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu-local/secret`,
      headers: authHeaders(activeApp.cookie),
      payload: { token: 'new-origin-token-abc' },
    });
    expect(rebindRes.statusCode).toBe(200);

    const afterRebindSources = VaultFeedSourcesResponse.parse(
      (
        await activeApp.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/feeds/sources`,
          headers: authHeaders(activeApp.cookie),
        })
      ).json(),
    );
    expect(afterRebindSources.sources[0]).toMatchObject({
      hasAuthToken: true,
      tokenOriginMismatch: false,
    });

    await activeApp.context.notesFeedScout.fetchFullContentSource(vault.id, 'zhihu-local');
    expect(attackerRequests.at(-1)).toEqual({
      url: '/hijacked.json',
      auth: 'Bearer new-origin-token-abc',
    });
  });
});
