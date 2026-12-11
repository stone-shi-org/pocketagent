import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@pocketagent/protocol';
import { createTestApp, waitFor, sleep, type TestApp } from './helpers.js';

const execFileAsync = promisify(execFile);

/**
 * These tests stand up a tmux server on a private socket and treat it as if it
 * were the user's own. That is the only honest way to test adoption: the whole
 * feature is about joining a process PocketAgent did not start and must not
 * damage.
 */
const USER_SOCKET = `pa-user-vitest-${process.pid}`;
/** PocketAgent's own socket, for the one test that runs the tmux backend. */
const OWN_SOCKET = `pa-own-vitest-${process.pid}`;

async function tmuxAvailable(): Promise<boolean> {
  try {
    await execFileAsync('tmux', ['-V']);
    return true;
  } catch {
    return false;
  }
}

const IS_WIN32 = process.platform === 'win32';
const HAS_TMUX = !IS_WIN32 && (await tmuxAvailable());
// PA-276: tmux adoption is unsupported on Windows (lite host profile).
const describeTmux = describe.skipIf(IS_WIN32 || !HAS_TMUX);

async function tmux(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('tmux', ['-L', USER_SOCKET, ...args]);
  return stdout;
}

async function killServers(): Promise<void> {
  for (const socket of [USER_SOCKET, OWN_SOCKET]) {
    try {
      await execFileAsync('tmux', ['-L', socket, 'kill-server']);
    } catch {
      /* no server running */
    }
  }
}

/**
 * Start a session on the "user's" tmux server, as if they had typed it.
 *
 * `new-session -d` returns before the pane has finished exec'ing, and until it
 * does tmux reports the pre-exec cwd — which is outside the workspace root and
 * would make the pane invisible to adoption. Wait for the real one.
 */
async function startUserSession(name: string, cwd: string, cmd: string[]): Promise<void> {
  await tmux(
    '-f', '/dev/null',
    'new-session', '-d', '-s', name, '-c', cwd, '-x', '100', '-y', '30',
    '--', ...cmd,
  );
  await waitFor(async () => (await panePath(name)) === cwd, { timeout: 5000 });
}

/** Query one field per session/pane. `display-message -t` does not resolve these. */
async function paneField(name: string, format: string): Promise<string | null> {
  const out = await tmux('list-panes', '-a', '-F', `#{session_name}|${format}`);
  for (const line of out.split('\n')) {
    const [session, value] = line.split('|');
    if (session === name) return value ?? null;
  }
  return null;
}

const panePath = (name: string): Promise<string | null> =>
  paneField(name, '#{pane_current_path}');

/** How many clients are attached to this session right now. */
async function sessionAttached(name: string): Promise<number> {
  const out = await tmux('list-sessions', '-F', '#{session_name}|#{session_attached}');
  for (const line of out.split('\n')) {
    const [session, attached] = line.split('|');
    if (session === name) return Number(attached ?? 0);
  }
  return 0;
}

async function userSessionExists(name: string): Promise<boolean> {
  try {
    await tmux('has-session', '-t', `=${name}`);
    return true;
  } catch {
    return false;
  }
}

describe('adoption is off unless configured', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(() => t.cleanup());

  it('reports itself disabled and offers nothing', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: false, targets: [] });
  });

  it('refuses an adopt request outright', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: {
        agent: 'shell',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        adoptTargetId: 'anything-at-all',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('adoption_disabled');
  });

  it('requires authentication to enumerate sessions', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/adoptable' });
    expect(res.statusCode).toBe(401);
  });
});

describeTmux('adopting a tmux session on a foreign server', () => {
  let t: TestApp;

  beforeAll(() => killServers());
  afterAll(() => killServers());

  beforeEach(async () => {
    t = await createTestApp({ POCKETAGENT_ADOPT_TMUX_SOCKET: USER_SOCKET });
  });

  afterEach(async () => {
    await t.cleanup();
    await killServers();
  });

  async function listTargets(): Promise<{ enabled: boolean; targets: any[] }> {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it('lists a session whose working directory is inside a workspace root', async () => {
    await startUserSession('mywork', t.projectDir, ['sleep', '120']);

    const body = await listTargets();
    expect(body.enabled).toBe(true);
    const target = body.targets.find((x) => x.sessionName === 'mywork');
    expect(target).toBeDefined();
    expect(target.cwd).toBe(t.projectDir);
    expect(target.cols).toBe(100);
    expect(target.rows).toBe(30);
    // Nobody is looking at it yet.
    expect(target.attachedClients).toBe(0);
    // The browser gets an opaque handle, never a tmux target string.
    expect(target.id).not.toContain('mywork');
  });

  it('never lists a session outside the workspace roots', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-')));
    try {
      await startUserSession('elsewhere', outside, ['sleep', '120']);
      await startUserSession('allowed', t.projectDir, ['sleep', '120']);

      const names = (await listTargets()).targets.map((x) => x.sessionName);
      expect(names).toContain('allowed');
      expect(names).not.toContain('elsewhere');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('lists exactly one target per session, however many windows or panes it has', async () => {
    // Regression for the earlier per-pane design: a split window or an extra
    // window used to surface as separate, independently-attachable targets,
    // which is exactly what the simplified design gives up in favor of a
    // plain, unmodified `attach-session` — one row in the Shell dialog per
    // tmux session, full stop.
    await startUserSession('busysession', t.projectDir, ['sleep', '120']);
    await tmux('split-window', '-t', 'busysession', '-c', t.projectDir, '--', 'sleep', '120');
    await tmux('new-window', '-t', 'busysession', '-c', t.projectDir, '--', 'sleep', '120');

    await waitFor(async () => {
      const targets = (await listTargets()).targets.filter((x) => x.sessionName === 'busysession');
      return targets.length === 1;
    }, { timeout: 5000 });
  });

  it('rejects an id that does not resolve to a live, contained session', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: {
        agent: 'shell',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        adoptTargetId: 'AAAAAAAAAAAAAAAAAAAAAA',
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });

  it('attaches to the session and drives the same shell the user has open', async () => {
    await startUserSession('shared', t.projectDir, [
      '/bin/bash', '--norc', '--noprofile', '-i',
    ]);
    await sleep(500);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'shared');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    const info = created.json();

    expect(info.adopted).toBe(true);
    expect(info.adoptSessionName).toBe('shared');
    // The session's size wins over whatever the browser asked for; adopting
    // must not resize a terminal the user is sitting at. 31, not 30: nobody
    // else was attached, so this falls back to the window's content area
    // (`-y 30` above) plus the one row tmux's default status line reserves —
    // see `AdoptionService.liveClientSize`. Attaching this client's raw PTY
    // at exactly 30 would make tmux carve a status row out of it again,
    // shrinking the shared window by one row.
    expect(info.cols).toBe(100);
    expect(info.rows).toBe(31);

    const session = t.context.sessions.getOrThrow(info.id);
    await waitFor(() => session.buffer.replayAfter(0).data.length > 0, { timeout: 10_000 });

    // Typing from the browser reaches the user's shell.
    session.write('echo ADOPTED_MARKER\n');
    await waitFor(
      () => session.buffer.replayAfter(0).data.includes('ADOPTED_MARKER'),
      { timeout: 10_000 },
    );

    // tmux now sees a real client attached to the session directly — no
    // ephemeral bookkeeping session in between.
    expect(await sessionAttached('shared')).toBeGreaterThanOrEqual(1);
  });

  it('ignores a resize against an adopted session unless the client explicitly opts in with force', async () => {
    // The browser is expected to withhold resize for a pane it does not own
    // (see TerminalPage.tsx's knowsAdoptedRef), but that is one client's
    // discipline, not a guarantee — the server must refuse it independently,
    // since tmux would otherwise size the shared window to whichever client
    // asked, resizing a real terminal sitting on the same pane. Regression
    // for exactly that: a resize race in the browser once slipped past the
    // client-side guard and reached here anyway.
    await startUserSession('resize-guard', t.projectDir, ['sleep', '120']);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'resize-guard');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    const info = created.json();
    // See the equivalent assertion above: content area (30) + the default
    // status line's one row.
    expect(info.cols).toBe(100);
    expect(info.rows).toBe(31);
    const session = t.context.sessions.getOrThrow(info.id);

    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const address = t.app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws?v=${PROTOCOL_VERSION}`, {
      headers: { cookie: t.cookie },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const send = (message: unknown): void => ws.send(JSON.stringify(message));

      // A same-size `attach` first, so the plain `resize` below is exercised
      // on its own rather than folded into the attach path.
      send({ type: 'attach', sessionId: info.id, cols: 100, rows: 31 });
      await sleep(200); // let the attach land

      send({ type: 'resize', sessionId: info.id, cols: 80, rows: 24 });
      await sleep(200);
      expect(session.cols).toBe(100);
      expect(session.rows).toBe(31);

      send({ type: 'resize', sessionId: info.id, cols: 80, rows: 24, force: true });
      await waitFor(() => session.cols === 80 && session.rows === 24);

      // The same guard applies to the size an `attach` (e.g. on reconnect)
      // carries — not just the standalone `resize` message.
      send({ type: 'detach', sessionId: info.id });
      send({ type: 'attach', sessionId: info.id, cols: 90, rows: 28 });
      await sleep(200);
      expect(session.cols).toBe(80);
      expect(session.rows).toBe(24);

      send({ type: 'attach', sessionId: info.id, cols: 90, rows: 28, force: true });
      await waitFor(() => session.cols === 90 && session.rows === 28);
    } finally {
      ws.terminate();
    }
  });

  it('attaches directly to the session — no bookkeeping session is created, and window navigation is shared like any other client', async () => {
    // The earlier design created a per-attach tmux "session group" member so
    // each PocketAgent client could park on its own window independently.
    // The simplified design gives that up on purpose: attaching is a plain
    // `attach-session`, there is exactly one tmux session involved, and
    // whichever window is active is shared with every client of it — the
    // same as two real terminals attached to the same session share it.
    await startUserSession('multiwindow', t.projectDir, ['sleep', '120']);
    await tmux('new-window', '-d', '-t', 'multiwindow', '-c', t.projectDir, '--', 'sleep', '120');

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'multiwindow');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    await waitFor(async () => (await sessionAttached('multiwindow')) >= 1, { timeout: 10_000 });

    const allSessions = (await tmux('list-sessions', '-F', '#{session_name}'))
      .split('\n')
      .filter(Boolean);
    expect(allSessions).toEqual(['multiwindow']);

    await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${created.json().id}`,
      headers: { cookie: t.cookie },
    });
    await waitFor(async () => (await sessionAttached('multiwindow')) === 0, { timeout: 10_000 });

    // The real session and both its windows are untouched by attach/detach.
    expect(await userSessionExists('multiwindow')).toBe(true);
    const windowsAfter = await tmux('list-windows', '-t', 'multiwindow', '-F', '#{window_index}');
    expect(windowsAfter.split('\n').filter(Boolean)).toHaveLength(2);
  });

  it("reuses an already-attached client's size instead of shrinking the session's window on repeated attach", async () => {
    // Regression: naively spawning a new attaching client at the window's
    // own *listed* size (content area, already minus the status line) makes
    // tmux's `window-size latest` policy treat that shorter client as
    // authoritative and shrink the window by exactly the status line's
    // height — verified against a real tmux server. Reusing an
    // already-attached client's own full size avoids that regardless of the
    // per-pane/per-window machinery this design gives up.
    await startUserSession('stablesize', t.projectDir, ['sleep', '120']);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'stablesize');
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(first.statusCode).toBe(201);
    await waitFor(async () => (await sessionAttached('stablesize')) >= 1, { timeout: 10_000 });

    const heightBefore = await paneField('stablesize', '#{window_height}');

    const targetAgain = (await listTargets()).targets.find((x) => x.sessionName === 'stablesize');
    const second = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: targetAgain.id },
    });
    expect(second.statusCode).toBe(201);
    await waitFor(async () => (await sessionAttached('stablesize')) >= 2, { timeout: 10_000 });

    expect(await paneField('stablesize', '#{window_height}')).toBe(heightBefore);
  });

  it('runs the attach client as a direct child, not inside our own tmux', async () => {
    // Whatever the configured backend is, an adopted session must spawn the
    // tmux *client* directly — otherwise killing it would kill a pane we own
    // rather than simply detaching from the user's.
    await t.cleanup();
    t = await createTestApp({
      POCKETAGENT_ADOPT_TMUX_SOCKET: USER_SOCKET,
      POCKETAGENT_BACKEND: 'tmux',
      POCKETAGENT_TMUX_SOCKET: OWN_SOCKET,
    });
    await startUserSession('direct-child', t.projectDir, ['sleep', '120']);
    await sleep(400);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'direct-child');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().backend).toBe('direct');
  });

  it('terminating an adopted session detaches — it does not kill the user\'s work', async () => {
    await startUserSession('survivor', t.projectDir, ['sleep', '120']);
    await sleep(400);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'survivor');
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    const id = created.json().id as string;

    await waitFor(async () => (await sessionAttached('survivor')) >= 1, { timeout: 10_000 });

    const deleted = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    expect(deleted.statusCode).toBe(200);

    // The PocketAgent session ends...
    await waitFor(() => {
      const info = t.context.sessions.find(id);
      return info !== null && info.status !== 'running' && info.status !== 'starting';
    }, { timeout: 10_000 });

    // ...but the user's session is untouched, with the client simply gone.
    expect(await userSessionExists('survivor')).toBe(true);
    await waitFor(async () => (await sessionAttached('survivor')) === 0, { timeout: 10_000 });

    // The process the user started is still running.
    const panePid = Number(await paneField('survivor', '#{pane_pid}'));
    expect(() => process.kill(panePid, 0)).not.toThrow();
  });

  it('shutting the server down leaves the adopted session alive', async () => {
    await startUserSession('outlives-us', t.projectDir, ['sleep', '120']);
    await sleep(400);

    const target = (await listTargets()).targets.find((x) => x.sessionName === 'outlives-us');
    await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    await waitFor(async () => (await sessionAttached('outlives-us')) >= 1, { timeout: 10_000 });

    await t.app.close();

    expect(await userSessionExists('outlives-us')).toBe(true);
  });

  it(
    "shutting down a durable-backend server still kills the adopted session's local attach client",
    async () => {
      // Regression: `SessionManager.shutdown()` used to decide "detach, don't
      // kill" off the manager's own configured backend rather than per
      // session. An adopted session always runs its local attach client on
      // the direct backend (see "runs the attach client as a direct child"
      // above) regardless of what the manager's *primary* backend is — so
      // with `POCKETAGENT_BACKEND=tmux` (the recommended, durable production
      // config, unlike this describe block's own default), the old code
      // called `detachProcess()` on the adopted session too, and
      // `DirectProcessHandle.detach()` is a no-op that never kills anything.
      // The local `tmux attach-session` client this server had spawned was
      // silently orphaned rather than exiting — harmless to the user's
      // foreign session, which must still survive, but a leftover process in
      // the systemd unit's cgroup that outlives the unit systemd believes it
      // just stopped.
      await t.cleanup();
      t = await createTestApp({
        POCKETAGENT_ADOPT_TMUX_SOCKET: USER_SOCKET,
        POCKETAGENT_BACKEND: 'tmux',
        POCKETAGENT_TMUX_SOCKET: OWN_SOCKET,
      });

      await startUserSession('durable-adopt', t.projectDir, ['sleep', '120']);
      await sleep(400);

      const target = (await listTargets()).targets.find((x) => x.sessionName === 'durable-adopt');
      const created = await t.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: { cookie: t.cookie },
        payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().backend).toBe('direct');
      const attachClientPid = created.json().pid as number;
      await waitFor(async () => (await sessionAttached('durable-adopt')) >= 1, { timeout: 10_000 });

      await t.app.close();

      // The foreign session the user was working in is untouched...
      expect(await userSessionExists('durable-adopt')).toBe(true);
      // ...but the local attach client this server spawned to view it is
      // actually gone, not leaked as an orphan.
      await waitFor(
        () => {
          try {
            process.kill(attachClientPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        { timeout: 10_000 },
      );
    },
  );

  it('reports the adopted session\'s stable id, and keeps it filed under Shell after a restart', async () => {
    // Regression for: detaching a shell chat and reopening the Shell dialog
    // used to always create an unrelated new "Shell" entry, because nothing
    // tied a session row back to the tmux session it came from once the row
    // stopped being live. `adoptTargetId` is that missing link — it must
    // survive on the row (not just live in memory) so a session read back
    // from disk after a restart is still recognized as the same tmux
    // session, and still filed under the "Shell" category rather than
    // leaking into whatever real directory it happened to be in.
    const workspaceRoot = t.workspaceRoot;
    const db = t.db;

    await startUserSession('reattach-me', t.projectDir, ['sleep', '120']);
    const target = (await listTargets()).targets.find((x) => x.sessionName === 'reattach-me');

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    const info = created.json();
    expect(info.adopted).toBe(true);
    // Persisted, not just used to resolve the request — this is the field
    // that lets a later attach recognize it is the same tmux session.
    expect(info.adoptTargetId).toBe(target.id);
    const id = info.id as string;

    // Detach, the way the "Detach" button in the Shell dialog does.
    await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    await waitFor(() => {
      const found = t.context.sessions.find(id);
      return found !== null && found.status !== 'running' && found.status !== 'starting';
    });

    // ---- restart, same database ---------------------------------------
    // Forces `sessions.find(id)` to read the row back from SQLite
    // (`rowToInfo`) instead of the live in-memory object (`toInfo`) — the
    // code path that used to hardcode `adopted: false` unconditionally.
    await t.app.close();
    t = await createTestApp(
      { POCKETAGENT_ADOPT_TMUX_SOCKET: USER_SOCKET, POCKETAGENT_WORKSPACE_ROOTS: workspaceRoot },
      db,
    );

    const revived = t.context.sessions.find(id);
    expect(revived).not.toBeNull();
    expect(revived!.adopted).toBe(true);
    expect(revived!.adoptTargetId).toBe(target.id);

    // And the home screen still files it under "Shell" — now a top-level
    // category of its own (PA-25) rather than a synthetic project — and not
    // under the real project directory the session happened to be in.
    const listed = await t.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: t.cookie },
    });
    const body = listed.json();
    expect(body.shells.map((s: { sessionId: string | null }) => s.sessionId)).toContain(id);
    expect(body.projects.map((p: { cwd: string }) => p.cwd)).not.toContain('virtual:shell');
    expect(
      body.projects.flatMap((p: { chats: { sessionId: string | null }[] }) =>
        p.chats.map((c) => c.sessionId),
      ),
    ).not.toContain(id);
  });

  it('creates a brand-new named tmux session and lists it like any other', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
      payload: { name: 'fresh-one' },
    });
    expect(created.statusCode).toBe(201);
    const target = created.json();
    expect(target.sessionName).toBe('fresh-one');
    // The new session starts in the first configured workspace root — there
    // is no other cwd to infer one from a plain "create" request.
    expect(target.cwd).toBe(t.workspaceRoot);

    // It is a real session on the "user's" socket, not something scoped to
    // PocketAgent — a plain terminal on that socket would see it too.
    expect(await userSessionExists('fresh-one')).toBe(true);

    await waitFor(async () => {
      const listed = (await listTargets()).targets.map((x) => x.sessionName);
      return listed.includes('fresh-one');
    });
  });

  it('refuses to create a session whose name is already taken', async () => {
    await startUserSession('taken', t.projectDir, ['sleep', '120']);

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
      payload: { name: 'taken' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('rejects a name with characters outside the allowed set', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
      payload: { name: 'not:a:valid:name' },
    });
    expect(res.statusCode).toBe(409);
    expect(await userSessionExists('not:a:valid:name')).toBe(false);
  });

  it('creates a new session and attaches to it in one flow, the way the Shell dialog does', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/adoptable',
      headers: { cookie: t.cookie },
      payload: { name: 'create-and-attach' },
    });
    expect(created.statusCode).toBe(201);
    const target = created.json();

    const session = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: {
        agent: 'shell',
        cwd: target.cwd,
        cols: target.cols,
        rows: target.rows,
        transport: 'terminal',
        adoptTargetId: target.id,
      },
    });
    expect(session.statusCode).toBe(201);
    expect(session.json().adopted).toBe(true);
    await waitFor(async () => (await sessionAttached('create-and-attach')) >= 1, { timeout: 10_000 });
  });

  it('creates an adoptable session in a directory outside configured workspace roots', async () => {
    // Shell/adopted tmux sessions belong to the user and can run anywhere on
    // the system (e.g. recreating an agent-rc shell session in a folder not
    // declared in POCKETAGENT_WORKSPACE_ROOTS). POST /api/adoptable must allow
    // valid directories outside workspace roots.
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-ws-')));
    try {
      const created = await t.app.inject({
        method: 'POST',
        url: '/api/adoptable',
        headers: { cookie: t.cookie },
        payload: { name: 'outside-ws-tmux', cwd: outside },
      });
      expect(created.statusCode).toBe(201);
      const target = created.json();
      expect(target.cwd).toBe(outside);

      const session = await t.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: { cookie: t.cookie },
        payload: {
          agent: 'shell',
          cwd: target.cwd,
          cols: target.cols,
          rows: target.rows,
          transport: 'terminal',
          adoptTargetId: target.id,
        },
      });
      expect(session.statusCode).toBe(201);
      expect(session.json().adopted).toBe(true);
      expect(session.json().cwd).toBe(outside);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('clears finished shell sessions via /api/shells/clear-finished', async () => {
    // The Shell category clears through a route of its own, with no cwd in
    // the body (PA-25). It has to: a shell row's `cwd` column is the pane's
    // real directory, so "every finished shell" was never expressible as a
    // path — which is why the original Shell card's "Clear finished chats"
    // shipped 404ing on a `'virtual:shell'` sentinel that no directory
    // resolve could ever accept.
    await startUserSession('clearable', t.projectDir, ['sleep', '120']);
    const target = (await listTargets()).targets.find((x) => x.sessionName === 'clearable');

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, adoptTargetId: target.id },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    // Detach so the chat is finished, not running.
    await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    await waitFor(() => {
      const found = t.context.sessions.find(id);
      return found !== null && found.status !== 'running' && found.status !== 'starting';
    });

    const shellRowIds = async (): Promise<(string | null)[]> => {
      const res = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: t.cookie } });
      return res.json().shells.map((s: { sessionId: string | null }) => s.sessionId);
    };
    expect(await shellRowIds()).toContain(id);

    const cleared = await t.app.inject({
      method: 'POST',
      url: '/api/shells/clear-finished',
      headers: { cookie: t.cookie },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().removedSessions).toBeGreaterThanOrEqual(1);
    expect(await shellRowIds()).not.toContain(id);
  });

  it('clears a finished non-adopted shell too, not just an adopted pane', async () => {
    // The clear has to mirror `isShellSession` exactly, or the category lists
    // a row that "Clear finished" silently leaves behind. A plain shell has
    // no `adopt_target_id`, so the old adopted-only DELETE missed it.
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24, transport: 'terminal' },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    expect(created.json().adopted).toBe(false);

    await t.app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: { cookie: t.cookie } });
    await waitFor(() => {
      const found = t.context.sessions.find(id);
      return found !== null && found.status !== 'running' && found.status !== 'starting';
    });

    const cleared = await t.app.inject({
      method: 'POST',
      url: '/api/shells/clear-finished',
      headers: { cookie: t.cookie },
    });
    expect(cleared.statusCode).toBe(200);
    const res = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: t.cookie } });
    expect(res.json().shells.map((s: { sessionId: string | null }) => s.sessionId)).not.toContain(id);
  });
});
