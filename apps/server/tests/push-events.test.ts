import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_COOKIE_NAME } from '@pocketagent/protocol';
import { createTestApp, type TestApp } from './helpers.js';

async function waitForStreamEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 3000,
): Promise<{ ended: boolean; text: string }> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const step = await Promise.race([
      reader.read().then((r) => ({ kind: 'read' as const, r })),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), remaining),
      ),
    ]);
    if (step.kind === 'timeout') {
      return { ended: false, text };
    }
    if (step.r.done) {
      return { ended: true, text };
    }
    text += decoder.decode(step.r.value, { stream: true });
  }
  return { ended: false, text };
}

describe('GET /api/push/events (SSE)', () => {
  let testApp: TestApp;
  let serverUrl: string;

  beforeEach(async () => {
    testApp = await createTestApp();
    await testApp.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = testApp.app.server.address();
    if (typeof addr === 'object' && addr !== null) {
      serverUrl = `http://127.0.0.1:${addr.port}`;
    } else {
      throw new Error('Server address is not AddressInfo');
    }
  });

  afterEach(async () => {
    await testApp.cleanup();
  });

  it('rejects unauthenticated requests', async () => {
    const res = await fetch(`${serverUrl}/api/push/events`);
    expect(res.status).toBe(401);
  });

  it('connects to SSE stream and receives broadcast push payloads', async () => {
    // PA-63: Authenticate using a minted Hub bearer credential
    const hubCred = testApp.context.hubCredentials.mint('test-hub');

    const controller = new AbortController();
    const res = await fetch(`${serverUrl}/api/push/events`, {
      headers: {
        authorization: `Bearer ${hubCred.token}`,
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();

    // Small yield to ensure server has registered the SSE event listener
    await new Promise((r) => setTimeout(r, 50));

    // Trigger a push event on the server
    await testApp.context.push.send({
      title: 'Approval Required',
      body: 'Agent needs permission to run bash',
      url: '/#/s/session-123',
      tag: 'perm-456',
    });

    let received = '';
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const { done, value } = await reader!.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('Approval Required')) break;
    }

    controller.abort();
    reader?.releaseLock();

    expect(received).toContain('data:');
    expect(received).toContain('Approval Required');
    expect(received).toContain('/#/s/session-123');
    expect(received).toContain('perm-456');
  });

  it('replays pending approvals immediately on connect', async () => {
    // Create a structured session and inject a pending approval
    const session = await testApp.context.sessions.create({
      agent: 'claude',
      cwd: testApp.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'Writing tests',
    });

    // Emulate a pending permission request on the structured session
    (session as any).pending.set('perm-test-1', {
      event: {
        kind: 'permission_request',
        id: 'perm-test-1',
        toolName: 'Bash',
        description: 'Run rm -rf /tmp/scratch',
        permissionSuggestions: [],
      },
      resolve: () => {},
    });

    const controller = new AbortController();
    const res = await fetch(`${serverUrl}/api/push/events`, {
      headers: {
        cookie: testApp.cookie,
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();

    let received = '';
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const { done, value } = await reader!.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('Writing tests')) break;
    }

    controller.abort();
    reader?.releaseLock();

    expect(received).toContain('data:');
    expect(received).toContain('PocketAgent — approval needed');
    expect(received).toContain('Writing tests is waiting for your decision');
    expect(received).toContain(`/#/s/${encodeURIComponent(session.id)}`);
  });

  it('PA-371 review fix: closes cookie SSE stream on logout, session revocation, and expiry without closing Hub streams', async () => {
    const hubCred = testApp.context.hubCredentials.mint('surviving-hub');
    const sessionB = testApp.context.auth.createSession('sibling-browser');
    const cookieB = `${AUTH_COOKIE_NAME}=${sessionB.id}`;

    const cookieCtrlA = new AbortController();
    const cookieCtrlB = new AbortController();
    const hubCtrl = new AbortController();

    const [resA, resB, resHub] = await Promise.all([
      fetch(`${serverUrl}/api/push/events`, {
        headers: { cookie: testApp.cookie, accept: 'text/event-stream' },
        signal: cookieCtrlA.signal,
      }),
      fetch(`${serverUrl}/api/push/events`, {
        headers: { cookie: cookieB, accept: 'text/event-stream' },
        signal: cookieCtrlB.signal,
      }),
      fetch(`${serverUrl}/api/push/events`, {
        headers: { authorization: `Bearer ${hubCred.token}`, accept: 'text/event-stream' },
        signal: hubCtrl.signal,
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resHub.status).toBe(200);

    const readerA = resA.body!.getReader();
    const readerB = resB.body!.getReader();
    const readerHub = resHub.body!.getReader();
    // Consume initial ready frame on all three streams.
    await Promise.all([readerA.read(), readerB.read(), readerHub.read()]);

    // 1) Logging out session A immediately terminates stream A while B and Hub stay open.
    const logoutRes = await fetch(`${serverUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: testApp.cookie },
    });
    expect(logoutRes.status).toBe(200);

    const endA = await waitForStreamEnd(readerA);
    expect(endA.ended).toBe(true);

    // Emit an event: B and Hub still receive it.
    await testApp.context.push.send({
      title: 'PocketAgent — turn complete',
      body: 'Still connected',
      url: '/#/s/sess-alive-1',
      tag: 'turn-complete-sess-alive-1',
    });
    const decoder = new TextDecoder();
    const [chunkB, chunkHub] = await Promise.all([readerB.read(), readerHub.read()]);
    expect(chunkB.done).toBe(false);
    expect(decoder.decode(chunkB.value)).toContain('sess-alive-1');
    expect(chunkHub.done).toBe(false);
    expect(decoder.decode(chunkHub.value)).toContain('sess-alive-1');

    // 2) Revoking session B closes stream B; revoking Hub credential closes Hub stream.
    testApp.context.auth.destroySession(sessionB.id);
    expect((await waitForStreamEnd(readerB)).ended).toBe(true);

    testApp.context.hubCredentials.revoke(hubCred.id);
    expect((await waitForStreamEnd(readerHub)).ended).toBe(true);

    cookieCtrlA.abort();
    cookieCtrlB.abort();
    hubCtrl.abort();
    readerA.releaseLock();
    readerB.releaseLock();
    readerHub.releaseLock();
  });

  it('PA-371 review fix: closes cookie SSE stream on session expiry before delivering any post-expiry event', async () => {
    let nowMs = Date.now();
    const expiringApp = await createTestApp(
      { POCKETAGENT_SESSION_TTL_HOURS: '1' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        authClock: () => nowMs,
        sessionExpirySweepIntervalMs: 0,
      },
    );
    try {
      await expiringApp.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = expiringApp.app.server.address();
      if (typeof addr !== 'object' || addr === null) throw new Error('expected AddressInfo');
      const url = `http://127.0.0.1:${addr.port}`;

      const ctrl = new AbortController();
      const res = await fetch(`${url}/api/push/events`, {
        headers: { cookie: expiringApp.cookie, accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read(); // ready frame

      // Advance clock past 1h idle TTL without running background sweep.
      nowMs += 2 * 60 * 60 * 1000;

      // Attempting to broadcast a new event detects expiry immediately and closes without sending it.
      await expiringApp.context.push.send({
        title: 'PocketAgent — approval needed',
        body: 'Must not leak after expiry',
        url: '/#/s/sess-expired',
        tag: 'approval-sess-expired',
        approvalId: 'perm-expired-1',
      });

      const ended = await waitForStreamEnd(reader);
      expect(ended.ended).toBe(true);
      expect(ended.text).not.toContain('perm-expired-1');

      ctrl.abort();
      reader.releaseLock();
    } finally {
      await expiringApp.cleanup();
    }
  });
});
