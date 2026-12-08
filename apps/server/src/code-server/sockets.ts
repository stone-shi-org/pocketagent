export interface DestroyableHandle {
  destroy(): void;
}

/**
 * PA-228: Live spliced code-server WebSocket connections (and in-flight dials),
 * indexed by browser login `sessionId`.
 *
 * Modeled directly on `apps/hub/src/proxy/sockets.ts` (`SocketRegistry`), keyed
 * by PocketAgent login session instead of host id. Holds ONLY destroyable
 * handles — no buffers, no byte counters, no frame metadata — preserving the
 * dumb-pipe "editor and terminal traffic is never logged or persisted"
 * invariant by construction.
 *
 * Wired to `AuthService.onSessionRevoked` and `AuthService.onAllSessionsRevoked`
 * so logging out (`POST /api/auth/logout`) or revoking a session from another
 * device (`DELETE /api/auth/sessions/:id`) immediately tears down every open
 * code-server WebSocket owned by that session, without disturbing any other
 * active session's sockets.
 */
export class CodeServerSocketRegistry {
  private readonly bySession = new Map<string, Set<DestroyableHandle>>();

  /** Track one or more destroyable handles for a browser session. Returns a detach fn. */
  track(sessionId: string, ...handles: DestroyableHandle[]): () => void {
    let set = this.bySession.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.bySession.set(sessionId, set);
    }
    for (const handle of handles) set.add(handle);
    return () => {
      const current = this.bySession.get(sessionId);
      if (current === undefined) return;
      for (const handle of handles) current.delete(handle);
      if (current.size === 0) this.bySession.delete(sessionId);
    };
  }

  countFor(sessionId: string): number {
    return this.bySession.get(sessionId)?.size ?? 0;
  }

  /**
   * Immediately destroy every live code-server connection owned by one browser
   * session. Uses `.destroy()` rather than composing a WebSocket close frame
   * because this path deliberately owns no WebSocket frame encoder.
   */
  closeSession(sessionId: string): number {
    const set = this.bySession.get(sessionId);
    if (set === undefined) return 0;
    const handles = [...set];
    this.bySession.delete(sessionId);
    for (const handle of handles) {
      try {
        handle.destroy();
      } catch {
        // Socket may already be torn down.
      }
    }
    return handles.length;
  }

  closeAll(): void {
    for (const sessionId of [...this.bySession.keys()]) {
      this.closeSession(sessionId);
    }
  }
}
