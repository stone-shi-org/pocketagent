import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, openDatabase, readSetting } from '../src/db/index.js';
import { createTestApp, type TestApp } from './helpers.js';

/**
 * The general "every setting is database-backed, seeded once from `.env`,
 * never read from it again" behavior — see `apps/server/src/settings/` and
 * the settings-page plan. `settings.test.ts` covers `skipPermissionsEnabled`
 * specifically (it isn't one of `SETTINGS_FIELDS`); this covers the other
 * 21 fields via one representative live field (`maxSessions`) and one
 * restart-required field (`claudeBin`).
 */

function headers(t: TestApp): Record<string, string> {
  return { cookie: t.cookie };
}

describe('generalized settings fields over HTTP', () => {
  let t: TestApp;

  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('seeds every field from .env on first boot', async () => {
    t = await createTestApp({ MAX_SESSIONS: '7', POCKETAGENT_CLAUDE_BIN: 'my-claude' });
    const res = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.settings.maxSessions).toBe(7);
    expect(body.settings.claudeBin).toBe('my-claude');
    expect(body.restartRequiredKeys).toContain('claudeBin');
    expect(body.restartRequiredKeys).not.toContain('maxSessions');
    expect(body.fixed.host).toBe('127.0.0.1');
  });

  it('a live field (maxSessions) takes effect immediately, no restart', async () => {
    t = await createTestApp({ MAX_SESSIONS: '10' });
    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { maxSessions: 3 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings.maxSessions).toBe(3);
    // The live SessionManager reads this off the same mutated `config` object.
    expect(t.context.config.maxSessions).toBe(3);
  });

  it('a persisted value outranks a later .env change on the next boot', async () => {
    const db = openDatabase(':memory:');

    const t1 = await createTestApp({ MAX_SESSIONS: '10' }, db);
    await t1.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t1),
      payload: { maxSessions: 42 },
    });
    await t1.cleanup();

    // Restart against the same database with a *different* env value — this
    // is exactly the dev/prod-mixup shape: env changed, database did not.
    const t2 = await createTestApp({ MAX_SESSIONS: '10' }, db);
    const res = await t2.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t2) });
    expect(res.json().settings.maxSessions).toBe(42);
    await t2.cleanup();
    db.close();
  });

  it('rejects an out-of-range value rather than silently clamping it', async () => {
    t = await createTestApp();
    const res = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { maxSessions: 999 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('liveSttModel and liveSttTtsModel take effect immediately with no restart required (PA-81)', async () => {
    t = await createTestApp();
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(initial.json().settings.liveSttModel).toBe('');
    expect(initial.json().settings.liveSttTtsModel).toBe('');
    expect(initial.json().restartRequiredKeys).not.toContain('liveSttModel');
    expect(initial.json().restartRequiredKeys).not.toContain('liveSttTtsModel');

    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { liveSttModel: 'whisper-large-v3-turbo-q8_0', liveSttTtsModel: 'kokoro-82m-v1' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings.liveSttModel).toBe('whisper-large-v3-turbo-q8_0');
    expect(patch.json().settings.liveSttTtsModel).toBe('kokoro-82m-v1');
    expect(t.context.config.liveSttModel).toBe('whisper-large-v3-turbo-q8_0');
    expect(t.context.config.liveSttTtsModel).toBe('kokoro-82m-v1');
  });

  it('voiceTurnSensitivity and voiceTurnSilenceMs default to 5/800 and take effect with no restart (PA-83)', async () => {
    t = await createTestApp();
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(initial.json().settings.voiceTurnSensitivity).toBe(5);
    expect(initial.json().settings.voiceTurnSilenceMs).toBe(800);
    expect(initial.json().restartRequiredKeys).not.toContain('voiceTurnSensitivity');
    expect(initial.json().restartRequiredKeys).not.toContain('voiceTurnSilenceMs');

    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { voiceTurnSensitivity: 8, voiceTurnSilenceMs: 1200 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings.voiceTurnSensitivity).toBe(8);
    expect(patch.json().settings.voiceTurnSilenceMs).toBe(1200);
    expect(t.context.config.voiceTurnSensitivity).toBe(8);
    expect(t.context.config.voiceTurnSilenceMs).toBe(1200);
  });

  it('voiceSpokenSummaryEnabled defaults on and takes effect with no restart (PA-84)', async () => {
    t = await createTestApp();
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    // On by default: the spoken summary is the feature, and the knob exists to
    // stop appending to prompts rather than to re-enable narrating code.
    expect(initial.json().settings.voiceSpokenSummaryEnabled).toBe(true);
    expect(initial.json().restartRequiredKeys).not.toContain('voiceSpokenSummaryEnabled');

    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { voiceSpokenSummaryEnabled: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings.voiceSpokenSummaryEnabled).toBe(false);
    // Read live in `ws/index.ts`'s prompt handler, so the very next turn of an
    // already-running session honours it.
    expect(t.context.config.voiceSpokenSummaryEnabled).toBe(false);
  });

  it('rejects out-of-range voiceTurnSensitivity/voiceTurnSilenceMs rather than clamping', async () => {
    t = await createTestApp();
    const tooSensitive = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { voiceTurnSensitivity: 11 },
    });
    expect(tooSensitive.statusCode).toBe(400);

    const tooLongSilence = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { voiceTurnSilenceMs: 5000 },
    });
    expect(tooLongSilence.statusCode).toBe(400);
  });

  it('defaults outputBufferBytes to 16 MiB and applies PATCH updates live to SessionManager', async () => {
    t = await createTestApp();
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().settings.outputBufferBytes).toBe(16 * 1024 * 1024);
    expect(initial.json().restartRequiredKeys).not.toContain('outputBufferBytes');

    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { outputBufferBytes: 32 * 1024 * 1024, maxSessions: 1 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings.outputBufferBytes).toBe(32 * 1024 * 1024);

    // Verify SessionManager observes the live getters rather than the boot
    // snapshot: the newly created session gets the updated 32 MiB buffer size,
    // and the lowered maxSessions=1 rejects a second session immediately.
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: headers(t),
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, transport: 'terminal' },
    });
    expect(first.statusCode).toBe(201);
    const live = t.context.sessions.getOrThrow(first.json().id as string);
    expect(live.transport === 'terminal' ? live.spec.outputBufferBytes : live.spec.eventBufferBytes).toBe(
      32 * 1024 * 1024,
    );

    const second = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: headers(t),
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, transport: 'terminal' },
    });
    expect(second.statusCode).toBe(429);
  });

  it('migrates untouched 2 MiB output_buffer_bytes rows to 16 MiB while preserving custom values', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-buf-mig-'));
    try {
      const migrationIndex = MIGRATIONS.findIndex(
        (m) => m.includes("output_buffer_bytes") && m.includes("'16777216'"),
      );
      expect(migrationIndex).toBeGreaterThan(0);

      // Case 1: untouched old default (2 MiB) -> upgraded to 16 MiB.
      const defaultDbPath = path.join(dir, 'default.db');
      const seed1 = new Database(defaultDbPath);
      seed1.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
      seed1.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migrationIndex);
      for (const m of MIGRATIONS.slice(0, migrationIndex)) seed1.exec(m);
      seed1.prepare("INSERT INTO settings (key, value) VALUES ('output_buffer_bytes', '2097152')").run();
      seed1.close();

      const upgraded1 = openDatabase(defaultDbPath);
      expect(readSetting(upgraded1, 'output_buffer_bytes')).toBe('16777216');
      upgraded1.close();

      // Case 2: customized value (8 MiB) -> left untouched.
      const customDbPath = path.join(dir, 'custom.db');
      const seed2 = new Database(customDbPath);
      seed2.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
      seed2.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migrationIndex);
      for (const m of MIGRATIONS.slice(0, migrationIndex)) seed2.exec(m);
      seed2.prepare("INSERT INTO settings (key, value) VALUES ('output_buffer_bytes', '8388608')").run();
      seed2.close();

      const upgraded2 = openDatabase(customDbPath);
      expect(readSetting(upgraded2, 'output_buffer_bytes')).toBe('8388608');
      upgraded2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('notesVaultsDir defaults to ~/Notes, updates live without restart, and validates unsafe paths', async () => {
    t = await createTestApp();
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().settings.notesVaultsDir).toBe(path.join(os.homedir(), 'Notes'));
    expect(initial.json().restartRequiredKeys).not.toContain('notesVaultsDir');

    const customDir = path.join(os.tmpdir(), 'pocketagent-notes-vaults-custom');
    const updated = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { notesVaultsDir: customDir },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().settings.notesVaultsDir).toBe(customDir);
    expect(t.context.config.notesVaultsDir).toBe(customDir);

    // Expands ~/... to an absolute path.
    const tildeRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { notesVaultsDir: '~/MyVaults' },
    });
    expect(tildeRes.statusCode).toBe(200);
    expect(tildeRes.json().settings.notesVaultsDir).toBe(path.join(os.homedir(), 'MyVaults'));

    // Rejects filesystem root, relative paths, and dataDir overlap.
    const rootRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { notesVaultsDir: '/' },
    });
    expect(rootRes.statusCode).toBe(400);

    const relRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { notesVaultsDir: 'relative/notes' },
    });
    expect(relRes.statusCode).toBe(400);

    const dataDirRes = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { notesVaultsDir: path.join(t.context.config.dataDir, 'notes') },
    });
    expect(dataDirRes.statusCode).toBe(400);
  });

  it('sessionMaxLifetimeHours seeds from env, updates live without restart, and validates range (PA-223)', async () => {
    t = await createTestApp({ POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '2000' });
    const initial = await t.app.inject({ method: 'GET', url: '/api/settings', headers: headers(t) });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().settings.sessionMaxLifetimeHours).toBe(2000);
    expect(initial.json().restartRequiredKeys).not.toContain('sessionMaxLifetimeHours');

    // 0 disables the cap live.
    const uncapped = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { sessionMaxLifetimeHours: 0 },
    });
    expect(uncapped.statusCode).toBe(200);
    expect(uncapped.json().settings.sessionMaxLifetimeHours).toBe(0);
    expect(t.context.config.sessionMaxLifetimeMs).toBe(0);

    // Negative or above 10 years is rejected.
    const neg = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { sessionMaxLifetimeHours: -1 },
    });
    expect(neg.statusCode).toBe(400);

    const tooBig = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { sessionMaxLifetimeHours: 99_999 },
    });
    expect(tooBig.statusCode).toBe(400);
  });
});
