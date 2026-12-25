import { Suspense, useEffect, useRef, useState } from 'react';
import type { ProjectInfo, SessionInfo } from '@pocketagent/protocol';
import { AgentPage } from './AgentPage.js';
import type { TranscriptJumpTarget } from '../components/Transcript.js';
import { TerminalPage } from '../lazy-pages.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  clearActiveSessionTransport,
  reportActiveSessionTransport,
} from '../agent/ios-navigation.js';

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
  jumpTarget,
  projects,
}: {
  sessionId: string;
  onBack: () => void;
  onApiError: (error: unknown) => void;
  onResumed: (sessionId: string) => void;
  /** PA-165: see `AgentPage`'s `active`. */
  active?: boolean;
  /** PA-323: Optional jump-to-turn target when opened from Chat Transcript Search. */
  jumpTarget?: TranscriptJumpTarget | null;
  /**
   * PA-314: Desktop host project slice already polled by `useHostFleet`.
   * Passed down so session headers resolve git branch/status with zero extra
   * network requests; omitted on mobile / standalone where `GET /api/sessions/:id`
   * provides optional git metadata.
   */
  projects?: readonly ProjectInfo[] | null;
}): JSX.Element {
  const api = useHostApi();
  const [resolved, setResolved] = useState<SessionInfo | null>(null);
  const [missing, setMissing] = useState(false);
  // Keep callback props in refs so inline lambdas passed by App / DesktopShell
  // do not re-trigger the transport lookup and remount AgentPane on every poller tick.
  const onApiErrorRef = useRef(onApiError);
  useEffect(() => {
    onApiErrorRef.current = onApiError;
  }, [onApiError]);

  useEffect(() => {
    let cancelled = false;
    setResolved(null);
    setMissing(false);
    api
      .getSession(sessionId)
      .then((info) => {
        if (cancelled) return;
        setResolved(info);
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

  // PA-347: Report the active session's resolved transport so App.tsx keeps
  // native left-edge swipe-back enabled for structured Agent chats and strictly
  // disabled while loading or viewing an xterm.js terminal.
  const activeResolvedTransport =
    resolved && resolved.id === sessionId ? resolved.transport : null;
  useEffect(() => {
    if (!active) {
      clearActiveSessionTransport(sessionId);
      return;
    }
    reportActiveSessionTransport(sessionId, activeResolvedTransport);
    return () => {
      clearActiveSessionTransport(sessionId);
    };
  }, [active, sessionId, activeResolvedTransport]);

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
  // Never render the previous session's resolved pane for a single frame when
  // `sessionId` changes on a still-mounted SessionRoute — doing so passes the
  // new `sessionId` into the old `AgentPane`/`PromptBox`, leaking drafts and
  // racing pending-prompt handoff before `setResolved(null)` runs.
  const activeResolved = resolved && resolved.id === sessionId ? resolved : null;
  if (activeResolved === null) return <div className="spinner">Opening session…</div>;
  const projectProps = projects !== undefined ? { projects } : {};
  if (activeResolved.transport === 'structured') {
    return (
      <AgentPage
        key={sessionId}
        sessionId={sessionId}
        initialSession={activeResolved}
        onBack={onBack}
        onApiError={onApiError}
        onResumed={onResumed}
        active={active}
        {...(jumpTarget !== undefined ? { jumpTarget } : {})}
        {...projectProps}
      />
    );
  }
  return (
    <Suspense fallback={<div className="spinner">Opening terminal…</div>}>
      <TerminalPage
        key={sessionId}
        sessionId={sessionId}
        initialSession={activeResolved}
        onBack={onBack}
        onApiError={onApiError}
        onResumed={onResumed}
        active={active}
        {...projectProps}
      />
    </Suspense>
  );
}
