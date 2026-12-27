import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PROXY_DENY_PREFIXES, resolveProxyTarget } from '../src/proxy/allowlist.js';
import { createTestHub, registerHost, startStubBackend, type StubBackend, type TestHub } from './helpers.js';

describe('resolveProxyTarget', () => {
  it('routes a host API path and keeps the query', () => {
    expect(resolveProxyTarget('/h/dev01/api/sessions?limit=5')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/sessions?limit=5',
    });
  });

  it('mounts the default host at the bare root (D6b)', () => {
    expect(resolveProxyTarget('/api/projects')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/projects',
    });
  });

  it('proxies Notes vault routes for both default and named hosts (PA-188)', () => {
    expect(resolveProxyTarget('/api/notes/vaults')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/notes/vaults',
    });
    expect(resolveProxyTarget('/h/dev01/api/notes/vaults/v1/note?path=Welcome.md')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/notes/vaults/v1/note?path=Welcome.md',
    });
    // PA-189: vault SSE event stream and rescan endpoint proxy cleanly through the Hub.
    expect(resolveProxyTarget('/api/notes/vaults/v1/events')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/notes/vaults/v1/events',
    });
    expect(resolveProxyTarget('/h/dev01/api/notes/vaults/v1/events')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/notes/vaults/v1/events',
    });
    expect(resolveProxyTarget('/h/dev01/api/notes/vaults/v1/rescan')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/notes/vaults/v1/rescan',
    });
    // PA-191: vault chat listing endpoint proxies cleanly through the Hub.
    expect(resolveProxyTarget('/api/notes/vaults/v1/chats')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/notes/vaults/v1/chats',
    });
    expect(resolveProxyTarget('/h/dev01/api/notes/vaults/v1/chats')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/notes/vaults/v1/chats',
    });
    // PA-192: cross-vault search endpoint proxies cleanly through the Hub.
    expect(resolveProxyTarget('/api/notes/search')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/notes/search',
    });
    expect(resolveProxyTarget('/h/dev01/api/notes/search')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/notes/search',
    });
    // PA-193: link index, backlinks, tags, quick switcher, and rename/undo endpoints proxy cleanly.
    for (const upstream of [
      '/api/notes/vaults/v1/backlinks?path=Topics%2FArchitecture.md',
      '/api/notes/vaults/v1/tags?tag=project%2Falpha',
      '/api/notes/vaults/v1/index/notes',
      '/api/notes/vaults/v1/rename/preview',
      '/api/notes/vaults/v1/rename',
      '/api/notes/vaults/v1/changes/rename_123/undo',
      '/api/notes/vaults/v1/attachments?name=diagram.png&notePath=Welcome.md',
      '/api/notes/vaults/v1/annotations?path=Welcome.md',
      '/api/notes/vaults/v1/annotations?all=1&kind=callout&limit=20',
      '/api/notes/vaults/v1/annotations/01J00000000000000000000001',
      '/api/notes/vaults/v1/translate',
      '/api/notes/vaults/v1/dictation/cleanup',
    ]) {
      expect(resolveProxyTarget(upstream)).toEqual({
        kind: 'proxy',
        hostId: null,
        upstreamPath: upstream,
      });
      expect(resolveProxyTarget(`/h/dev01${upstream}`)).toEqual({
        kind: 'proxy',
        hostId: 'dev01',
        upstreamPath: upstream,
      });
    }
  });

  it("keeps the Hub's own namespaces away from the default host", () => {
    expect(resolveProxyTarget('/api/hub/hosts').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/login').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/logout').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/me').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/passkeys').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/passkeys/login/start').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/passkeys/login/verify').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/passkeys/register/start').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/passkeys/pk-1').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/device/start').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/device/poll').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/device/lookup').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/device/approve').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/device/deny').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/sessions').kind).toBe('hub');
    expect(resolveProxyTarget('/api/auth/sessions/sess-1').kind).toBe('hub');
    expect(resolveProxyTarget('/api/client-errors').kind).toBe('hub');
    expect(resolveProxyTarget('/api/client-errors/extra').kind).toBe('hub');
    expect(resolveProxyTarget('/health').kind).toBe('hub');
  });

  it('proxies /health under a host prefix, for protocol negotiation', () => {
    expect(resolveProxyTarget('/h/dev01/health')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/health',
    });
  });

  it('serves everything else from the Hub bundle', () => {
    expect(resolveProxyTarget('/assets/index-abc.js').kind).toBe('static');
    expect(resolveProxyTarget('/').kind).toBe('static');
  });

  it('refuses a non-API path under a host prefix', () => {
    // A backend answers any non-API path with its own copy of the SPA shell
    // and a 200, so forwarding this would serve a second, differently-based
    // bundle from inside the Hub's origin.
    expect(resolveProxyTarget('/h/dev01/assets/x.js').kind).toBe('reject');
    expect(resolveProxyTarget('/h/dev01/').kind).toBe('reject');
    expect(resolveProxyTarget('/h/dev01/api/client-errors').kind).toBe('reject');
    expect(resolveProxyTarget('/h/dev01/api/client-errors/foo').kind).toBe('reject');
  });

  it('routes /h/<id>/code and /h/<id>/code/* as code-proxy while keeping bare /code/* and siblings off the proxy (PA-238)', () => {
    for (const [url, upstreamPath] of [
      ['/h/dev01/code', '/code'],
      ['/h/dev01/code/', '/code/'],
      ['/h/dev01/code/?folder=%2Fdata%2Frepo', '/code/?folder=%2Fdata%2Frepo'],
      ['/h/dev01/code/static/app.js', '/code/static/app.js'],
      ['/h/dev01/code/ws', '/code/ws'],
      ['/h/dev01/code/ws?reconnectionToken=abc', '/code/ws?reconnectionToken=abc'],
    ] as const) {
      expect(resolveProxyTarget(url), url).toEqual({
        kind: 'code-proxy',
        hostId: 'dev01',
        upstreamPath,
      });
    }
    // Case variants, percent-encoded prefix, traversal, and sibling names under
    // `/h/<id>/` are rejected without dialing any backend.
    for (const url of [
      '/h/dev01/CODE/',
      '/h/dev01/%63ode/',
      '/h/dev01/code/../api/sessions',
      '/h/dev01/codex',
      '/h/dev01/codefoo',
      '/h/dev01/code-server',
    ]) {
      expect(resolveProxyTarget(url).kind, url).toBe('reject');
    }
    // Bare `/code/`, `/codex`, and `/codefoo` stay on the Hub's static SPA shell
    // (never proxied to the default host — Hub links always use `/h/<hostId>/code/`).
    expect(resolveProxyTarget('/code').kind).toBe('static');
    expect(resolveProxyTarget('/code/').kind).toBe('static');
    expect(resolveProxyTarget('/code/?folder=%2Frepo').kind).toBe('static');
    expect(resolveProxyTarget('/codex').kind).toBe('static');
    expect(resolveProxyTarget('/codefoo').kind).toBe('static');
  });

  it('refuses a percent-encoded host id rather than desynchronising the paths', () => {
    // `/h/%61bc/...` decodes to host `abc`; taking the offset from the decoded
    // id and slicing the raw path with it forwarded `bc/api/sessions` while
    // the deny list had been evaluated against `/api/sessions`.
    expect(resolveProxyTarget('/h/%61bc/api/sessions').kind).toBe('reject');
    expect(resolveProxyTarget('/h/de%7601/api/sessions').kind).toBe('reject');
  });

  it('keeps the validated path and the forwarded path in step', () => {
    // The property the above protects, stated directly: whatever is forwarded
    // must be what the deny list saw, modulo encoding that cannot change a
    // segment boundary.
    const target = resolveProxyTarget('/h/dev01/api/sessions/a%3Ab?x=1');
    expect(target).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      // `%3A` survives: re-encoding a decoded path is the lossy round trip
      // this module refuses to perform.
      upstreamPath: '/api/sessions/a%3Ab?x=1',
    });
  });

  it('refuses a host id that is not one', () => {
    expect(resolveProxyTarget('/h/UPPER/api/x').kind).toBe('reject');
    expect(resolveProxyTarget('/h/has_underscore/api/x').kind).toBe('reject');
    expect(resolveProxyTarget('/h//api/x').kind).toBe('reject');
  });

  describe('the hooks exclusion (PA-66 hard constraint #1)', () => {
    it('refuses the literal path', () => {
      expect(resolveProxyTarget('/h/dev01/api/hooks/foo').kind).toBe('reject');
      expect(resolveProxyTarget('/api/hooks/foo').kind).toBe('reject');
    });

    it('refuses every spelling that could decode to it', () => {
      // Reject-not-canonicalize: each of these is refused because of the
      // characters it contains, before any matching happens, so the deny
      // check below never has to reason about encodings.
      for (const url of [
        '/h/dev01/api/%68ooks/foo',
        '/h/dev01/api/hooks%2Ffoo',
        '/h/dev01/api/./hooks/foo',
        '/h/dev01/api/x/../hooks/foo',
        '/h/dev01/api/%2568ooks/foo',
        '/h/dev01/api\\hooks\\foo',
      ]) {
        expect(resolveProxyTarget(url).kind, url).toBe('reject');
      }
    });

    it('refuses the bare path with no trailing slash', () => {
      expect(resolveProxyTarget('/h/dev01/api/hooks').kind).toBe('reject');
      expect(resolveProxyTarget('/api/hooks').kind).toBe('reject');
    });

    it('refuses a case variant even though the backend would 404 it', () => {
      expect(resolveProxyTarget('/h/dev01/api/HOOKS/foo').kind).toBe('reject');
      expect(resolveProxyTarget('/h/dev01/api/Hooks/foo').kind).toBe('reject');
    });
  });

  it("refuses the rest of the backend's unauthenticated surface", () => {
    // The stated invariant is broader than hooks: nothing in a backend's
    // `PUBLIC_API_PATHS` is reachable through `/h/`, and no backend passkey
    // route is ever proxied through `/h/`.
    for (const path of [
      '/api/auth/login',
      '/api/auth/logout',
      '/api/auth/hub-bind',
      '/api/auth/me',
      '/api/auth/passkeys',
      '/api/auth/passkeys/login/start',
      '/api/auth/passkeys/login/verify',
      '/api/auth/passkeys/register/start',
      '/api/auth/passkeys/register/verify',
      '/api/auth/passkeys/pk-1',
      '/api/auth/PASSKEYS/login/start',
      '/api/auth/%70asskeys/login/start',
      '/api/auth/device',
      '/api/auth/device/start',
      '/api/auth/device/poll',
      '/api/auth/device/lookup',
      '/api/auth/device/approve',
      '/api/auth/device/deny',
      '/api/auth/DEVICE/start',
      '/api/auth/%64evice/start',
      '/api/auth/sessions',
      '/api/auth/sessions/sess-1',
      '/api/auth/SESSIONS',
      '/api/auth/%73essions',
    ]) {
      expect(resolveProxyTarget(`/h/dev01${path}`).kind, path).toBe('reject');
    }
  });

  it('still proxies per-host hub credential management', () => {
    // `/api/auth/hubs` is behind the gate and is what Settings → Hubs reads,
    // so it must not be caught by the `/api/auth/hub-bind` deny entry.
    expect(resolveProxyTarget('/h/dev01/api/auth/hubs').kind).toBe('proxy');
    // PA-87: on the default host (bare root), `/api/auth/hubs` and its deletion
    // subpath must proxy to the default backend rather than being trapped by
    // the Hub's `/api/auth/*` surface.
    expect(resolveProxyTarget('/api/auth/hubs')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/auth/hubs',
    });
    expect(resolveProxyTarget('/api/auth/hubs/cred-1')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/auth/hubs/cred-1',
    });
  });

  it('names a reason for every deny entry', () => {
    for (const entry of PROXY_DENY_PREFIXES) expect(entry.why.length).toBeGreaterThan(10);
  });
});

describe('the proxy refuses without dialing the backend', () => {
  let hub: TestHub;
  let backend: StubBackend;

  beforeEach(async () => {
    backend = await startStubBackend();
    hub = await createTestHub();
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl });
  });

  afterEach(async () => {
    await hub.cleanup();
    await backend.close();
  });

  it('404s a hooks delivery and never reaches the backend', async () => {
    const response = await fetch(`${hub.baseUrl}/h/dev01/api/hooks/foo`, {
      method: 'POST',
      headers: { cookie: hub.cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(404);
    // The assertion that matters. A 404 could also come *from* the backend;
    // what must be true is that nothing was forwarded at all.
    expect(backend.requests).toHaveLength(0);
  });

  it('refuses a hooks upgrade too', async () => {
    const response = await fetch(`${hub.baseUrl}/h/dev01/api/hooks/foo`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(404);
    expect(backend.requests).toHaveLength(0);
  });

  it('404s sibling/encoded code paths under /h/<id>/ without dialing the backend (PA-238)', async () => {
    for (const path of ['/h/dev01/codex', '/h/dev01/codefoo', '/h/dev01/CODE/', '/h/dev01/%63ode/']) {
      const response = await fetch(`${hub.baseUrl}${path}`, {
        headers: { cookie: hub.cookie },
      });
      expect(response.status, path).toBe(404);
    }
    const ws = new WebSocket(`${hub.baseUrl.replace('http://', 'ws://')}/h/dev01/codex`, {
      headers: { cookie: hub.cookie },
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      }),
    ).rejects.toThrow(/404/);
    expect(backend.requests).toHaveLength(0);
    expect(backend.wsConnections).toHaveLength(0);
  });

  it('answers a refused path and an unknown host identically', async () => {
    const refused = await fetch(`${hub.baseUrl}/h/dev01/api/hooks/foo`, {
      headers: { cookie: hub.cookie },
    });
    const unknown = await fetch(`${hub.baseUrl}/h/nosuchhost/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(refused.status).toBe(unknown.status);
    expect(await refused.text()).toBe(await unknown.text());
  });

  it('proxies an ordinary API path', async () => {
    const response = await fetch(`${hub.baseUrl}/h/dev01/api/sessions`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(200);
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]?.url).toBe('/api/sessions');
  });

  it('proxies /api/auth/hubs on the default host (PA-87)', async () => {
    const response = await fetch(`${hub.baseUrl}/api/auth/hubs`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(200);
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]?.url).toBe('/api/auth/hubs');
  });

  it('proxies PA-190 notes sync, conflict, and worktree routes (including branch names with slashes in query)', () => {
    for (const upstream of [
      '/api/notes/vaults/v1/sync',
      '/api/notes/vaults/v1/sync/conflicts',
      '/api/notes/vaults/v1/sync/conflicts/resolve',
      '/api/notes/vaults/v1/worktrees',
      '/api/notes/vaults/v1/worktrees/diff?branch=reorg%2F2026-11',
      '/api/notes/vaults/v1/worktrees/merge',
      '/api/notes/vaults/v1/worktrees/discard',
      '/api/notes/vaults/v1/capture',
      '/api/voice/transcribe',
    ]) {
      expect(resolveProxyTarget(`/h/dev01${upstream}`)).toEqual({
        kind: 'proxy',
        hostId: 'dev01',
        upstreamPath: upstream,
      });
    }
  });

  it('proxies PA-246 autocomplete metrics routes as ordinary /h/<hostId>/api/* paths', () => {
    for (const upstream of [
      '/api/autocomplete/metrics',
      '/api/autocomplete/stats?days=7',
      '/api/autocomplete/events?limit=100',
    ]) {
      expect(resolveProxyTarget(`/h/dev01${upstream}`)).toEqual({
        kind: 'proxy',
        hostId: 'dev01',
        upstreamPath: upstream,
      });
    }
  });

  it('proxies PA-362 session Git Diff endpoints for default and named hosts', async () => {
    expect(resolveProxyTarget('/api/sessions/sess-1/diff?maxChars=5000')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/sessions/sess-1/diff?maxChars=5000',
    });
    expect(resolveProxyTarget('/h/dev01/api/sessions/sess-1/diff?maxChars=5000')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/sessions/sess-1/diff?maxChars=5000',
    });

    const response = await fetch(`${hub.baseUrl}/h/dev01/api/sessions/sess-1/diff?maxChars=5000`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(200);
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]?.url).toBe('/api/sessions/sess-1/diff?maxChars=5000');
  });

  it('proxies PA-361 session pending permissions endpoint for default and named hosts', async () => {
    expect(resolveProxyTarget('/api/sessions/sess-1/permissions')).toEqual({
      kind: 'proxy',
      hostId: null,
      upstreamPath: '/api/sessions/sess-1/permissions',
    });
    expect(resolveProxyTarget('/h/dev01/api/sessions/sess-1/permissions')).toEqual({
      kind: 'proxy',
      hostId: 'dev01',
      upstreamPath: '/api/sessions/sess-1/permissions',
    });

    const response = await fetch(`${hub.baseUrl}/h/dev01/api/sessions/sess-1/permissions`, {
      headers: { cookie: hub.cookie },
    });
    expect(response.status).toBe(200);
    expect(backend.requests).toHaveLength(1);
    expect(backend.requests[0]?.url).toBe('/api/sessions/sess-1/permissions');
  });

  it('proxies PA-395 session/workspace file browser and CI build log endpoints transparently for default and named hosts', async () => {
    const paths = [
      '/api/sessions/sess-1/files?path=src&recursive=1&limit=200',
      '/api/sessions/sess-1/file?path=src%2Findex.ts&mode=text',
      '/api/workspaces/files?cwd=%2Frepo&path=src',
      '/api/workspaces/file?cwd=%2Frepo&path=README.md',
      '/api/ci/agent-builds/watch-1/logs?maxLines=200',
      '/api/cron/jobs',
      '/api/cron/jobs/job-1/runs?limit=25',
      '/api/cron/jobs/job-1/run',
      '/api/webhooks',
    ];

    for (const upstream of paths) {
      expect(resolveProxyTarget(upstream), upstream).toEqual({
        kind: 'proxy',
        hostId: null,
        upstreamPath: upstream,
      });
      expect(resolveProxyTarget(`/h/dev01${upstream}`), `/h/dev01${upstream}`).toEqual({
        kind: 'proxy',
        hostId: 'dev01',
        upstreamPath: upstream,
      });
    }

    // Traversal segments in the URL pathname are rejected before dialing any backend.
    expect(resolveProxyTarget('/h/dev01/api/sessions/sess-1/../files').kind).toBe('reject');
    expect(resolveProxyTarget('/h/dev01/api/ci/agent-builds/..%2Fsecret/logs').kind).toBe('reject');

    // End-to-end Hub proxy forward check for session file preview & CI logs.
    const fileRes = await fetch(
      `${hub.baseUrl}/h/dev01/api/sessions/sess-1/file?path=src%2Findex.ts&mode=text`,
      { headers: { cookie: hub.cookie } },
    );
    expect(fileRes.status).toBe(200);
    expect(backend.requests.at(-1)?.url).toBe('/api/sessions/sess-1/file?path=src%2Findex.ts&mode=text');

    const logsRes = await fetch(`${hub.baseUrl}/h/dev01/api/ci/agent-builds/watch-1/logs`, {
      headers: { cookie: hub.cookie },
    });
    expect(logsRes.status).toBe(200);
    expect(backend.requests.at(-1)?.url).toBe('/api/ci/agent-builds/watch-1/logs');
  });
});
