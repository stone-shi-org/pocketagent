import { Suspense, useEffect, useRef, useState } from 'react';
import { AgentPage } from './AgentPage.js';
import { TerminalPage } from '../lazy-pages.js';
import { useHostApi } from '../hosts/HostContext.js';

/**
 * Pick the renderer for a session.
 *
 * The transport is a property of the session, not of the URL, so this resolves
 * it once and then hands off. A short loading state is better than guessing and
 * mounting the wrong UI, which would clear the wrong kind of buffer.
 */
export function SessionRoute({
  sessionId,
  onBack,
  onApiError,
  onResumed,
  active = true,
}: {
  sessionId: string;
  onBack: () => void;
  onApiError: (error: unknown) => void;
  onResumed: (sessionId: string) => void;
  /** PA-165: see `AgentPage`'s `active`. */
  active?: boolean;
}): JSX.Element {
  const api = useHostApi();
  const [transport, setTransport] = useState<'terminal' | 'structured' | null>(null);
  const [missing, setMissing] = useState(false);
  // Keep callback props in refs so inline lambdas passed by App / DesktopShell
  // do not re-trigger the transport lookup and remount AgentPane on every poller tick.
  const onApiErrorRef = useRef(onApiError);
  useEffect(() => {
    onApiErrorRef.current = onApiError;
  }, [onApiError]);

  useEffect(() => {
    let cancelled = false;
    setTransport(null);
    setMissing(false);
    api
      .getSession(sessionId)
      .then((info) => {
        if (cancelled) return;
        setTransport(info.transport);
      })
      .catch((err) => {
        if (cancelled) return;
        onApiErrorRef.current(err);
        setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, api]);

  // PA-36: a session found to be gone closes its own tab (desktop) or
  // navigates back to the list (phone) without waiting for the manual
  // button below to be clicked — that button stays as a fallback (and as
  // what actually renders during the one frame before this effect runs),
  // but the fix for stale, session-id-titled tabs surviving a restart is
  // that nobody has to click anything for them to go away.
  useEffect(() => {
    if (missing) onBack();
  }, [missing, onBack]);

  if (missing) {
    return (
      <div className="app">
        <div className="empty">
          This session no longer exists.
          <br />
          <button type="button" onClick={onBack} style={{ marginTop: 16 }}>
            Back to sessions
          </button>
        </div>
      </div>
    );
  }
  if (transport === null) return <div className="spinner">Opening session…</div>;
  if (transport === 'structured') {
    return (
      <AgentPage
        sessionId={sessionId}
        onBack={onBack}
        onApiError={onApiError}
        onResumed={onResumed}
        active={active}
      />
    );
  }
  return (
    <Suspense fallback={<div className="spinner">Opening terminal…</div>}>
      <TerminalPage
        sessionId={sessionId}
        onBack={onBack}
        onApiError={onApiError}
        onResumed={onResumed}
        active={active}
      />
    </Suspense>
  );
}
