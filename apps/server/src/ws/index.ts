import type { FastifyPluginAsync } from 'fastify';
import type { WebSocket } from 'ws';
import {
  LIMITS,
  PROTOCOL_VERSION,
  appendSpokenSummaryInstruction,
  attachedImageNote,
  SERVER_PROTOCOL_RANGE,
  isSupportedProtocolVersion,
  WsCloseCode,
  parseClientMessage,
  type AgentEvent,
  type ErrorCode,
  type ServerMessage,
  type SessionStatus,
  type TerminalHintKind,
} from '@pocketagent/protocol';
import { isOriginAllowed } from '../auth/index.js';
import type { ManagedSession, StructuredLikeSession } from '../sessions/manager.js';
import { AgySession } from '../sessions/agy-session.js';
import type { PtySession } from '../sessions/pty-session.js';
import { AttachmentError, saveAttachmentToWorkspace, type StagedAttachment } from '../attachments/index.js';
import { attachmentPrincipal } from '../routes/attachments.js';
import { landSessionAttachments } from '../attachments/session-landing.js';
import type { TtsAudioChunk } from '../voice/tts-service.js';

/**
 * Only some structured backends can switch model/effort live (today: the
 * Claude Agent SDK, codex, agy and pi for model; the same four minus agy for
 * effort — opencode has neither). `StructuredLikeSession` is a bare union
 * with no shared interface for either (see `manager.ts`), so this checks for
 * the method at runtime instead of growing an `instanceof` chain that would
 * need editing every time a backend gains the feature.
 */
function canSetModel(
  session: StructuredLikeSession,
): session is StructuredLikeSession & { setModel: (model: string) => Promise<void> } {
  return typeof (session as { setModel?: unknown }).setModel === 'function';
}
function canSetEffort(
  session: StructuredLikeSession,
): session is StructuredLikeSession & { setEffort: (effort: string | null) => Promise<void> } {
  return typeof (session as { setEffort?: unknown }).setEffort === 'function';
}
function canSetMode(
  session: StructuredLikeSession,
): session is StructuredLikeSession & { setMode: (mode: string) => Promise<unknown> } {
  return typeof (session as { setMode?: unknown }).setMode === 'function';
}

/**
 * Authoritative half of "adopted panes are not resized unless the user
 * explicitly opts in" — the browser is expected to already withhold `resize`/
 * `attach`-with-size for an adopted session it has not been told to take over
 * (see `TerminalPage.tsx`'s `knowsAdoptedRef`), but that is one client's
 * discipline, not a guarantee. tmux sizes a shared window to its most
 * recently active client, so a resize this server actually applies reaches
 * every other client of that pane too — including a real terminal on
 * someone's desktop, not just whoever asked. `force` is the wire-level
 * evidence that a human actually chose to do that (the "Fit to this screen
 * anyway" opt-in), not a client's own guess; a non-adopted session has
 * nothing to protect and is always allowed through unconditionally.
 */
function mayResize(session: PtySession, force: boolean): boolean {
  return session.spec.adopted !== true || force;
}

/**
 * Close codes. 4000+ is the application-defined range. Shared with the client
 * via `WsCloseCode` in the protocol package — see that export's doc comment
 * for why this must not be a private, server-only enum.
 */
const CLOSE_PROTOCOL_MISMATCH = WsCloseCode.PROTOCOL_MISMATCH;
const CLOSE_UNAUTHORIZED = WsCloseCode.UNAUTHORIZED;
const CLOSE_FLOOD = WsCloseCode.FLOOD;
const CLOSE_BACKPRESSURE = WsCloseCode.BACKPRESSURE;

/**
 * Close reason for a version the socket will not accept.
 *
 * A WebSocket close reason is capped at 123 bytes, which this comfortably
 * fits; the client shows it verbatim when the host is not the one that served
 * the bundle, since in that case "reload the page" is the wrong advice and the
 * numbers are all a human has to go on.
 */
function protocolMismatchReason(): string {
  const { min, max } = SERVER_PROTOCOL_RANGE;
  return min === max
    ? `server speaks protocol v${min}`
    : `server speaks protocol v${min}-v${max}`;
}

/**
 * If a client stops reading (phone asleep, tunnel wedged) the kernel buffer
 * grows without bound. Past this point we drop the socket; the client will
 * reconnect and replay, which is cheaper than holding the data forever.
 */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** Crude flood guard: a human cannot type 300 messages a second. */
const MAX_MESSAGES_PER_SECOND = 300;

const HEARTBEAT_MS = 30_000;

interface Attachment {
  session: ManagedSession | null;
  detach: () => void;
  /** See `attachTo`'s `peek` parameter. */
  peek: boolean;
  /** Unregisters this attachment from `attachmentsBySession` below. */
  unregisterForgotten: () => void;
}

export const websocketRoutes: FastifyPluginAsync = async (app) => {
  const { sessions, config, promptQueue, localCommands, voiceTts, attachmentStaging, durableTurns } = app.pocket;

  /**
   * Every live attachment, across every connection, indexed by session id —
   * unlike a connection's own `attachments` map (keyed by session id but
   * scoped to that one socket), this is process-wide and lets `forget()`'s
   * and `terminate()`'s notifications below reach a tab that is attached but
   * idle, in a *different* connection than the one that closed the session
   * (PA-40). The callback takes the error to send rather than being
   * forget-specific, since `terminate()` needs the same fan-out with a
   * different, milder code (see `onTerminated` below) — one registry, two
   * possible reasons a session stops being worth staying attached to.
   */
  const attachmentsBySession = new Map<string, Set<(code: ErrorCode, message: string) => void>>();

  const registerAttachment = (
    sessionId: string,
    onClosedElsewhere: (code: ErrorCode, message: string) => void,
  ): (() => void) => {
    let set = attachmentsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      attachmentsBySession.set(sessionId, set);
    }
    set.add(onClosedElsewhere);
    return () => {
      set!.delete(onClosedElsewhere);
      if (set!.size === 0) attachmentsBySession.delete(sessionId);
    };
  };

  // Subscribed once, at plugin setup, not per connection — see
  // `SessionManager.onForgotten`'s own doc comment for why.
  sessions.onForgotten((sessionId) => {
    const set = attachmentsBySession.get(sessionId);
    if (!set) return;
    for (const onClosedElsewhere of [...set]) {
      onClosedElsewhere('not_found', 'Session is no longer available on this server.');
    }
  });

  // Same fan-out, for an explicit `terminate()` rather than a `forget()` —
  // see `SessionManager.onTerminated`'s own doc comment for why this is a
  // different code than the one above. Sent to *every* attachment, including
  // one on the same tab that requested the stop; that tab's own page already
  // knows it asked for this and ignores the redundant push (see
  // `AgentPage`/`TerminalPage`'s `stoppedHereRef`) rather than the server
  // trying to guess which connection issued the `DELETE` — there is no
  // reliable way to correlate an HTTP request with a WS connection here, and
  // guessing wrong would either leave a stale tab open or close the wrong one.
  sessions.onTerminated((sessionId) => {
    const set = attachmentsBySession.get(sessionId);
    if (!set) return;
    for (const onClosedElsewhere of [...set]) {
      onClosedElsewhere('terminated', 'This session was stopped from elsewhere.');
    }
  });

  // PA-199 (Round 4 §1): when boot re-activation brings an interrupted session
  // back live IN PLACE with a brand-new `epoch`, seamlessly promote any browser
  // tab attached to that session id so it gets a clean full replay on the same
  // URL without a redirect.
  const reactivatedListenersBySession = new Map<string, Set<() => void>>();
  const registerReactivatedListener = (sessionId: string, onReactivated: () => void): (() => void) => {
    let set = reactivatedListenersBySession.get(sessionId);
    if (!set) {
      set = new Set();
      reactivatedListenersBySession.set(sessionId, set);
    }
    set.add(onReactivated);
    return () => {
      set!.delete(onReactivated);
      if (set!.size === 0) reactivatedListenersBySession.delete(sessionId);
    };
  };
  sessions.onSessionReactivated((sessionId) => {
    const set = reactivatedListenersBySession.get(sessionId);
    if (!set) return;
    for (const notify of [...set]) notify();
  });

  // PA-199 (Round 5 B2): when boot re-activation fails (or is cancelled — A6),
  // notify open tabs attached to the resuming session so they leave
  // "Resuming…" and drop their reactivation listener.
  const gateEndedListenersBySession = new Map<string, Set<(reason: string) => void>>();
  const registerGateEndedListener = (
    sessionId: string,
    onGateEnded: (reason: string) => void,
  ): (() => void) => {
    let set = gateEndedListenersBySession.get(sessionId);
    if (!set) {
      set = new Set();
      gateEndedListenersBySession.set(sessionId, set);
    }
    set.add(onGateEnded);
    return () => {
      set!.delete(onGateEnded);
      if (set!.size === 0) gateEndedListenersBySession.delete(sessionId);
    };
  };
  durableTurns.onSessionGateEnded((sessionId, reason) => {
    const set = gateEndedListenersBySession.get(sessionId);
    if (!set) return;
    for (const notify of [...set]) notify(reason);
  });

  /**
   * The conversation-id counterpart of `attachmentsBySession` above (PA-40
   * round 3). `ChatPreviewPage` has no session to `attach` to — it reads a
   * finished chat's transcript once, over plain HTTP — so removing that chat
   * from a *different* tab/view never reached it through the mechanism
   * above, no matter how correctly that one was wired: `onForgotten`/
   * `onTerminated` are keyed by session id and fire only for a connection
   * that actually attached to a session. `watch_conversation` gives a
   * read-only preview tab something to register with instead.
   */
  const watchersByConversation = new Map<string, Set<() => void>>();

  const registerConversationWatch = (conversationId: string, onRemoved: () => void): (() => void) => {
    let set = watchersByConversation.get(conversationId);
    if (!set) {
      set = new Set();
      watchersByConversation.set(conversationId, set);
    }
    set.add(onRemoved);
    return () => {
      set!.delete(onRemoved);
      if (set!.size === 0) watchersByConversation.delete(conversationId);
    };
  };

  sessions.onChatHidden((conversationId) => {
    const set = watchersByConversation.get(conversationId);
    if (!set) return;
    for (const onRemoved of [...set]) onRemoved();
  });

  // A live browser WS is a non-idle socket on the underlying `http.Server`
  // for as long as the tab stays open — Node's own `server.close()` does not
  // resolve while one is open, the same way it would not resolve while an SSE
  // stream is (see `push.ts`'s own `preClose` hook and its comment). One
  // attached terminal tab was enough to reproduce a shutdown that hung until
  // systemd's `TimeoutStopSec` SIGKILLed the process, which read as "refuses
  // to start" on the next boot rather than as a slow stop. `@fastify/websocket`
  // decorates `websocketServer` with the underlying `ws.Server`, whose
  // `clients` set is every live socket regardless of which route or session it
  // belongs to — `terminate()`, not `close()`, because the process is going
  // away regardless (the same "short grace, not indefinite" call
  // `SessionManager.shutdown()` already makes) and the browser's own reconnect
  // logic already treats a dropped connection as routine.
  app.addHook('preClose', async () => {
    for (const client of app.websocketServer.clients) {
      client.terminate();
    }
  });

  app.get('/api/ws', { websocket: true }, (socket, request) => {
    const ws = socket as unknown as WebSocket;

    if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
      ws.close(CLOSE_UNAUTHORIZED, 'origin not allowed');
      return;
    }

    // PA-61: a *range*, not an equality test. With one lockstep-deployed
    // backend the two were the same thing; with a Hub fronting several
    // independently-upgraded ones, version skew is the steady state, so a
    // server has to be able to keep serving a bundle that is not its exact
    // twin. The range is `SERVER_PROTOCOL_RANGE`, which is also what `/health`
    // advertises — one constant, so a client cannot be told it is compatible
    // and then closed on anyway.
    //
    // Today `min === max`, so this rejects precisely what the equality check
    // rejected; see `PROTOCOL_MIN_SUPPORTED` for why widening the floor is a
    // deliberate per-version decision rather than a free consequence of this
    // change. The close reason names the whole range because the client puts it
    // in front of a human, who needs to know which version to get to.
    const requestedVersion = Number(
      (request.query as Record<string, string | undefined>)?.v ?? PROTOCOL_VERSION,
    );
    if (!isSupportedProtocolVersion(requestedVersion)) {
      ws.close(CLOSE_PROTOCOL_MISMATCH, protocolMismatchReason());
      return;
    }

    const attachments = new Map<string, Attachment>();
    // Unregister callbacks for this connection's own `watch_conversation`s,
    // keyed by conversation id — the connection-scoped mirror of
    // `attachments` above, for `registerConversationWatch` rather than
    // `attachTo`.
    const conversationWatches = new Map<string, () => void>();
    let alive = true;
    let messageCount = 0;
    let windowStart = Date.now();

    const send = (message: ServerMessage): void => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        request.log.warn({ buffered: ws.bufferedAmount }, 'ws backpressure, closing');
        ws.close(CLOSE_BACKPRESSURE, 'backpressure');
        return;
      }
      ws.send(JSON.stringify(message));
    };

    const sendError = (code: ErrorCode, message: string, sessionId?: string): void => {
      send({ type: 'error', code, message, ...(sessionId ? { sessionId } : {}) });
    };

    // PA-199 (Round 6 Nit 1): when a tab attached to an older sibling session
    // id queues a prompt onto the newer resuming session id sharing its
    // conversation, forward subsequent `prompt_queued` updates and
    // `prompt_released` back to the sibling `sessionId` this tab is watching.
    const forwardedPromptSessionIds = new Map<string, string>();

    // PA-11: tell this client when one of its prompts is parked on a busy
    // working tree, and again when it is finally sent or cancelled. Filtered to
    // sessions this socket is attached to (or prompts forwarded from a sibling
    // tab), so an unrelated chat's queue does not arrive here — and unsubscribed
    // on close alongside every other listener.
    const unsubscribeQueue = promptQueue.subscribe({
      onQueued: (sessionId, promptId, position, treeRoot, waitingForResume, failedReason, text) => {
        if (attachments.has(sessionId)) {
          send({
            type: 'prompt_queued',
            sessionId,
            promptId,
            position,
            treeRoot,
            ...(waitingForResume ? { waitingForResume: true } : {}),
            ...(failedReason
              ? { failedReason, ...(text !== undefined ? { text } : {}) }
              : {}),
          });
        }
        const forwardedSid = forwardedPromptSessionIds.get(promptId);
        if (forwardedSid && forwardedSid !== sessionId) {
          send({
            type: 'prompt_queued',
            sessionId: forwardedSid,
            promptId,
            position,
            treeRoot,
            ...(waitingForResume ? { waitingForResume: true } : {}),
            ...(failedReason
              ? { failedReason, ...(text !== undefined ? { text } : {}) }
              : {}),
          });
        }
      },
      onReleased: (sessionId, promptId, reason) => {
        if (attachments.has(sessionId)) {
          send({ type: 'prompt_released', sessionId, promptId, reason });
        }
        const forwardedSid = forwardedPromptSessionIds.get(promptId);
        if (forwardedSid) {
          forwardedPromptSessionIds.delete(promptId);
          if (forwardedSid !== sessionId) {
            send({ type: 'prompt_released', sessionId: forwardedSid, promptId, reason });
          }
        }
      },
    });

    const detachFrom = (sessionId: string): void => {
      const attachment = attachments.get(sessionId);
      if (!attachment) return;
      attachment.detach();
      attachment.unregisterForgotten();
      attachments.delete(sessionId);
      // Peek attaches never incremented the count in the first place — see
      // `attachTo`'s `peek` parameter.
      if (!attachment.peek && attachment.session) sessions.detach(sessionId);
    };

    /**
     * `peek` is for a background "just watching" attach (a fleet-overview
     * card, say): it still gets full replay and live frames, but must not
     * count as a real viewer. Without this, `SessionInfo.attachedClients` —
     * already shown to a user as "N viewer(s)" on an adopted pane — would
     * read as inflated by clients nobody watching the session would call
     * "attached".
     */
    const attachTo = (sessionId: string, afterSeq: number, epoch?: string, peek = false): void => {
      const session = sessions.get(sessionId);
      // PA-199 (Round 6 C2 / R6-2): during `reactivate()`'s spawn window, a
      // live session object already exists in `sessions.live` before the resume
      // prompt is delivered. Treat it as resuming until the boot gate clears.
      if (!session || durableTurns.isSessionResuming(sessionId)) {
        // A session the database remembers but this process does not: it ran
        // under a previous server. That is an ordinary end-of-life, not a
        // missing id, and saying "not found" about a session the user can see
        // in their list reads as a bug. Its output is gone — buffers are in
        // memory only — so there is nothing to attach to either way.
        const persisted = sessions.find(sessionId);
        if (persisted) {
          detachFrom(sessionId);
          send({ type: 'status', sessionId, status: persisted.status, session: persisted });
          if (!persisted.resuming) {
            sendError(
              'session_ended',
              'This session ended when the server restarted. Its output was not kept.',
              sessionId,
            );
          }
          if (persisted.transport === 'structured') {
            const unsubscribers: (() => void)[] = [];
            const onVoiceModeChanged = (enabled: boolean): void =>
              send({ type: 'voice_mode_changed', sessionId, enabled });
            voiceTts.on(`mode:${sessionId}`, onVoiceModeChanged);
            unsubscribers.push(() => voiceTts.off(`mode:${sessionId}`, onVoiceModeChanged));
            if (persisted.resuming) {
              const unregisterReactivated = registerReactivatedListener(sessionId, () => {
                // Promote this persisted/resuming attachment onto the live
                // session under the same id with its brand-new epoch.
                attachTo(sessionId, 0, undefined, peek);
              });
              const unregisterGateEnded = registerGateEndedListener(sessionId, () => {
                // Round 5 B2: boot re-activation failed or was cancelled — stop
                // listening for boot reactivation and push the updated terminal
                // session status so the pane leaves "Resuming…".
                unregisterReactivated();
                unregisterGateEnded();
                const updated = sessions.find(sessionId);
                if (updated) {
                  send({ type: 'status', sessionId, status: updated.status, session: updated });
                }
              });
              unsubscribers.push(unregisterReactivated, unregisterGateEnded);
            }

            attachments.set(sessionId, {
              session: null,
              peek,
              detach: () => {
                for (const off of unsubscribers) off();
              },
              unregisterForgotten: () => {},
            });
            // PA-199 (R3-1 / Round 5 B1): replay deferred queued prompts for an
            // interrupted session (either waiting to resume or parked after a
            // failed reactivation with `failedReason`).
            for (const parked of promptQueue.forSession(sessionId)) {
              send({
                type: 'prompt_queued',
                sessionId,
                promptId: parked.promptId,
                position: parked.position,
                treeRoot: parked.treeRoot,
                ...(parked.waitingForResume ? { waitingForResume: true } : {}),
                ...(parked.failedReason
                  ? {
                      failedReason: parked.failedReason,
                      ...(parked.text !== undefined ? { text: parked.text } : {}),
                    }
                  : {}),
              });
            }
          }
          return;
        }
        sendError('not_found', 'Session is no longer available on this server.', sessionId);
        return;
      }

      // Re-attaching over an existing attachment is normal after a flaky
      // reconnect where the server has not yet noticed the old socket died.
      detachFrom(sessionId);

      const onStatus = (status: SessionStatus): void =>
        send({ type: 'status', sessionId, status, session: sessions.toInfo(session) });
      const onExit = (exitCode: number | null, exitSignal: number | null): void =>
        send({ type: 'exit', sessionId, exitCode, exitSignal });

      // A resume is only valid within the epoch its sequence number came from.
      // After a restart-and-recover the stream is new, so an old `afterSeq`
      // must not be honoured: replay everything and tell the client to clear,
      // otherwise it would splice new output onto a stale screen.
      const epochMatches = epoch === undefined || epoch === session.epoch;
      const resumeFrom = epochMatches ? afterSeq : 0;
      const forceTruncated = !epochMatches && afterSeq > 0;

      const unsubscribers: (() => void)[] = [];
      session.on('status', onStatus);
      session.on('exit', onExit);
      unsubscribers.push(() => {
        session.off('status', onStatus);
        session.off('exit', onExit);
      });

      // Snapshot the buffer, then subscribe. Doing it in this order can duplicate
      // an item that lands in between; the client de-duplicates on `seq`.
      let attached: Extract<ServerMessage, { type: 'attached' }>;

      if (session.transport === 'structured') {
        const buffered = session.buffer.replayAfter(resumeFrom);
        const onEvent = (seq: number, event: AgentEvent): void =>
          send({ type: 'agent_event', sessionId, seq, event });
        session.on('event', onEvent);
        unsubscribers.push(() => session.off('event', onEvent));

        // PA-20 Phase 3: forward this session's synthesized TTS audio, if
        // any is ever produced (only while its live-listen mode is on).
        // Session-scoped event name (`audio:<id>`) rather than one generic
        // event every connection would have to filter on `sessionId` —
        // only a small number of sessions have voice mode on at once.
        // Deliberately not run through `EventBuffer`/`seq`/replay: stale
        // audio for a reply already superseded is not worth resurrecting on
        // reconnect, unlike `agent_event`.
        const onTtsAudio = (chunk: TtsAudioChunk): void =>
          send({ type: 'tts_audio', sessionId, ...chunk });
        voiceTts.on(`audio:${sessionId}`, onTtsAudio);
        unsubscribers.push(() => voiceTts.off(`audio:${sessionId}`, onTtsAudio));

        // Same per-session pub/sub, for the `voice_mode` toggle itself —
        // every tab attached to this session must agree on the state,
        // including the tab that sent the toggle (see
        // `VoiceTtsService.notifyModeChanged`'s doc comment).
        const onVoiceModeChanged = (enabled: boolean): void =>
          send({ type: 'voice_mode_changed', sessionId, enabled });
        voiceTts.on(`mode:${sessionId}`, onVoiceModeChanged);
        unsubscribers.push(() => voiceTts.off(`mode:${sessionId}`, onVoiceModeChanged));

        attached = {
          type: 'attached',
          session: sessions.toInfo(session),
          // Structured sessions carry no terminal bytes.
          replay: { data: '', fromSeq: 0, toSeq: 0, truncated: false },
          agentReplay: forceTruncated ? { ...buffered, truncated: true } : buffered,
          // Re-surface approvals still waiting, so a phone that reconnects mid
          // prompt is not staring at a session that looks stuck.
          pendingPermissions: session.pendingPermissions(),
        };
      } else {
        const buffered = session.buffer.replayAfter(resumeFrom);
        const onOutput = (seq: number, data: string): void =>
          send({ type: 'output', sessionId, seq, data });
        const onHint = (hints: TerminalHintKind[]): void =>
          send({ type: 'hint', sessionId, hints });
        // A resize this client did not ask for — see `ResizedMessage`. Sent
        // unconditionally rather than only for adopted sessions: the client
        // already has to decide whether to act on it (a session that fits the
        // viewport must keep fitting it), and gating here would just be a
        // second, drift-prone copy of that rule.
        const onResized = (cols: number, rows: number): void =>
          send({ type: 'resized', sessionId, cols, rows });
        session.on('output', onOutput);
        session.on('hint', onHint);
        session.on('resized', onResized);
        unsubscribers.push(() => {
          session.off('output', onOutput);
          session.off('hint', onHint);
          session.off('resized', onResized);
        });

        attached = {
          type: 'attached',
          session: sessions.toInfo(session),
          replay: forceTruncated ? { ...buffered, truncated: true } : buffered,
        };
      }

      // If this session is closed elsewhere while this attachment is still
      // live and idle — its record forgotten ("Remove chat" tapped from a
      // different tab/view) or the session explicitly stopped (a fleet
      // card's X, another tab's own Stop button, ...) — tell this connection
      // the same way a fresh `attach` to an already-closed session would,
      // then force it to detach (PA-40).
      const unregisterForgotten = registerAttachment(sessionId, (code, message) => {
        sendError(code, message, sessionId);
        detachFrom(sessionId);
      });

      attachments.set(sessionId, {
        session,
        peek,
        detach: () => {
          for (const off of unsubscribers) off();
        },
        unregisterForgotten,
      });
      if (!peek) sessions.attach(sessionId);

      send(attached);

      // Re-surface prompts of this session still parked on a busy working tree,
      // for the same reason `pendingPermissions` is replayed above: a phone that
      // reconnects must not be left looking at a message that seems to have
      // vanished.
      for (const parked of promptQueue.forSession(sessionId)) {
        send({
          type: 'prompt_queued',
          sessionId,
          promptId: parked.promptId,
          position: parked.position,
          treeRoot: parked.treeRoot,
          ...(parked.waitingForResume ? { waitingForResume: true } : {}),
          ...(parked.failedReason
            ? {
                failedReason: parked.failedReason,
                ...(parked.text !== undefined ? { text: parked.text } : {}),
              }
            : {}),
        });
      }

      if (!session.isAlive()) {
        send({
          type: 'exit',
          sessionId,
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
        });
      }
    };

    const requireAttached = (sessionId: string): ManagedSession | null => {
      const attachment = attachments.get(sessionId);
      if (!attachment || !attachment.session) {
        sendError('not_attached', 'Attach to the session before sending to it.', sessionId);
        return null;
      }
      return attachment.session;
    };

    /** Narrow to a live structured session, reporting the mismatch otherwise. */
    const requireStructured = (sessionId: string): StructuredLikeSession | null => {
      const session = requireAttached(sessionId);
      if (!session) return null;
      if (session.transport !== 'structured') {
        sendError('bad_message', 'This session is a terminal, not a structured agent.', sessionId);
        return null;
      }
      if (!session.isAlive()) {
        sendError('session_not_running', 'Session is not running.', sessionId);
        return null;
      }
      return session;
    };

    // PA-137: prompts from this tab, delivered strictly in order — see `case 'prompt'`.
    let promptChain: Promise<void> = Promise.resolve();

    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      // Rate window
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        messageCount = 0;
      }
      if (++messageCount > MAX_MESSAGES_PER_SECOND) {
        sendError('rate_limited', 'Too many messages.');
        ws.close(CLOSE_FLOOD, 'message flood');
        return;
      }

      if (isBinary) {
        sendError('bad_message', 'Binary frames are not supported.');
        return;
      }

      const text = raw.toString();
      if (Buffer.byteLength(text) > LIMITS.maxMessageBytes) {
        sendError('too_large', 'Message exceeds the size limit.');
        return;
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        sendError('bad_message', 'Message is not valid JSON.');
        return;
      }

      const message = parseClientMessage(json);
      if (!message) {
        // Unknown types and malformed payloads are rejected identically; we
        // never act on a frame we could not fully validate.
        sendError('bad_message', 'Message failed schema validation.');
        return;
      }

      switch (message.type) {
        case 'ping':
          send({ type: 'pong' });
          break;

        case 'attach': {
          attachTo(message.sessionId, message.afterSeq ?? 0, message.epoch, message.peek === true);
          const attached = attachments.get(message.sessionId);
          if (
            attached?.session &&
            attached.session.transport === 'terminal' &&
            message.cols &&
            message.rows &&
            mayResize(attached.session, message.force === true)
          ) {
            attached.session.resize(message.cols, message.rows);
          }
          break;
        }

        case 'detach':
          detachFrom(message.sessionId);
          break;

        case 'watch_conversation': {
          // Idempotent, like a re-`attach`: a `ChatPreviewPage` remount (a
          // fast route change, React StrictMode in dev, ...) must not leak a
          // second registration that then double-fires the removal push.
          conversationWatches.get(message.conversationId)?.();
          conversationWatches.set(
            message.conversationId,
            registerConversationWatch(message.conversationId, () => {
              send({ type: 'chat_removed', conversationId: message.conversationId });
              conversationWatches.delete(message.conversationId);
            }),
          );
          break;
        }

        case 'unwatch_conversation':
          conversationWatches.get(message.conversationId)?.();
          conversationWatches.delete(message.conversationId);
          break;

        case 'input': {
          const session = requireAttached(message.sessionId);
          if (!session) break;
          if (session.transport !== 'terminal') {
            sendError('bad_message', 'Structured sessions take prompts, not keystrokes.', message.sessionId);
            break;
          }
          if (!session.isAlive()) {
            sendError('session_not_running', 'Session is not running.', message.sessionId);
            break;
          }
          session.write(message.data);
          break;
        }

        case 'resize': {
          const session = requireAttached(message.sessionId);
          if (!session) break;
          // A structured session has no grid to resize; ignore rather than error
          // so a client that resizes indiscriminately is not punished.
          if (session.transport !== 'terminal') break;
          const terminal = session;
          if (!mayResize(terminal, message.force === true)) break;
          if (terminal.resize(message.cols, message.rows)) {
            app.pocket.sessions.persist(terminal);
          }
          break;
        }

        case 'signal': {
          // PA-199 (Round 6 C2 / R6-2 / Nit 1): check the boot gate FIRST
          // (before `sessions.get` / `requireAttached`), covering both
          // `reactivate()`'s spawn window and sibling tabs sharing `agent_session_id`.
          const resuming = durableTurns.resumingSessionFor(message.sessionId);
          if (resuming) {
            durableTurns.cancelResuming(
              'session',
              resuming.sessionId,
              'stopped by user while resuming',
            );
            voiceTts.cancel(resuming.sessionId);
            if (message.sessionId !== resuming.sessionId) voiceTts.cancel(message.sessionId);
            break;
          }
          const session = requireAttached(message.sessionId);
          if (!session) break;
          if (!session.isAlive()) {
            sendError('session_not_running', 'Session is not running.', message.sessionId);
            break;
          }
          if (session.transport !== 'terminal') {
            // The structured equivalent of Ctrl+C is an explicit interrupt.
            void session.interrupt();
            break;
          }
          session.signal(message.signal);
          break;
        }

        case 'prompt': {
          // PA-199 (Round 6 C2 / R6-2): check the boot gate FIRST (before
          // `sessions.get`), covering `reactivate()`'s spawn window as well as
          // sibling session ids sharing a resuming `agent_session_id`.
          const resuming = durableTurns.resumingSessionFor(message.sessionId);
          if (resuming) {
            const targetSessionId = resuming.sessionId;
            const persisted = sessions.find(targetSessionId);
            if (!persisted || persisted.transport !== 'structured') {
              sendError('session_not_running', 'Session is not running.', message.sessionId);
              break;
            }
            const attachmentIds = message.attachments ?? [];
            if (message.text.length === 0 && !message.image && attachmentIds.length === 0) {
              sendError('bad_message', 'A prompt needs text, an image, a file, or a mix.', message.sessionId);
              break;
            }
            if (!message.image && attachmentIds.length === 0) {
              const matchedLocal = localCommands.matchPromptText(message.text, persisted.agent);
              if (matchedLocal) {
                sendError(
                  'session_not_running',
                  `This session is still resuming after a server restart; run /${matchedLocal.command.name} once it is live.`,
                  message.sessionId,
                );
                break;
              }
            }
            let staged: StagedAttachment[] = [];
            try {
              staged = attachmentStaging.take(attachmentIds, attachmentPrincipal(request));
            } catch (err) {
              sendError('not_found', err instanceof Error ? err.message : 'An attached file is no longer available.', message.sessionId);
              break;
            }
            const sent = message;
            promptChain = promptChain.then(async () => {
              let promptText = sent.text;
              const notes: string[] = [];
              try {
                if (sent.image) {
                  const relPath = saveAttachmentToWorkspace(persisted.cwd, sent.image);
                  notes.push(attachedImageNote(relPath));
                }
                const landed = await landSessionAttachments(
                  attachmentStaging,
                  persisted.cwd,
                  persisted.agent,
                  staged,
                  request.log,
                  app.pocket.db,
                );
                notes.push(...landed.notes);
              } catch (err) {
                attachmentStaging.release(staged);
                sendError(
                  err instanceof AttachmentError && err.code === 'forbidden' ? 'bad_message' : 'internal',
                  `Could not save the attachment: ${err instanceof Error ? err.message : String(err)}`,
                  sent.sessionId,
                );
                return;
              }
              if (notes.length > 0) {
                const block = notes.join('\n');
                promptText = promptText ? `${promptText}\n\n${block}` : block;
              }
              if (config.voiceSpokenSummaryEnabled && sessions.isVoiceModeEnabled(targetSessionId)) {
                promptText = appendSpokenSummaryInstruction(promptText);
              }
              // Round 6 C2: re-check the boot gate FIRST after async attachment
              // landing (before checking `sessions.get`, covering the spawn window).
              if (durableTurns.isSessionResuming(targetSessionId)) {
                const parked = promptQueue.submitForResumingSession(
                  targetSessionId,
                  persisted.cwd,
                  promptText,
                  { turnContext: { origin: 'human' } },
                );
                if (!parked.queued) {
                  sendError(
                    'bad_message',
                    'The queue for this working tree is full while the session is resuming.',
                    sent.sessionId,
                  );
                } else if (sent.sessionId !== targetSessionId) {
                  // Round 6 Nit 1: acknowledge queued prompt to the sibling tab
                  // under its own `sessionId` and forward future updates/release.
                  forwardedPromptSessionIds.set(parked.promptId, sent.sessionId);
                  send({
                    type: 'prompt_queued',
                    sessionId: sent.sessionId,
                    promptId: parked.promptId,
                    position: parked.position,
                    treeRoot: parked.treeRoot,
                    waitingForResume: true,
                  });
                }
                return;
              }
              // The session finished resuming while attachments landed.
              const nowLive = sessions.get(targetSessionId);
              if (nowLive && nowLive.transport === 'structured' && nowLive.isAlive()) {
                const outcome = promptQueue.submit(nowLive, promptText, {
                  ...(sent.image ? { image: sent.image } : {}),
                  turnContext: { origin: 'human' },
                });
                if (outcome.queued && sent.sessionId !== targetSessionId) {
                  forwardedPromptSessionIds.set(outcome.promptId, sent.sessionId);
                  send({
                    type: 'prompt_queued',
                    sessionId: sent.sessionId,
                    promptId: outcome.promptId,
                    position: outcome.position,
                    treeRoot: outcome.treeRoot,
                  });
                } else if (!outcome.queued && outcome.full) {
                  sendError(
                    'bad_message',
                    'The queue for this working tree is full while the session is resuming.',
                    sent.sessionId,
                  );
                } else if (!outcome.queued && !outcome.sent) {
                  sendError('session_not_running', 'Session is not running.', sent.sessionId);
                }
                return;
              }
              sendError('session_not_running', 'Session is not running.', sent.sessionId);
            }).catch((err: unknown) => {
              request.log.warn({ err }, 'failed to queue a prompt for a resuming session');
            });
            break;
          }

          const session = requireStructured(message.sessionId);
          if (!session) break;
          const attachmentIds = message.attachments ?? [];
          if (message.text.length === 0 && !message.image && attachmentIds.length === 0) {
            sendError('bad_message', 'A prompt needs text, an image, a file, or a mix.', message.sessionId);
            break;
          }

          // PA-232: intercept server-side local slash commands BEFORE
          // `promptQueue.submit` (and before attachment/voice wrapping), so a
          // local command sent over `prompt` never queues behind a busy tree,
          // never reaches the model, and never produces a `user_prompt`.
          if (!message.image && attachmentIds.length === 0) {
            const matchedLocal = localCommands.matchPromptText(
              message.text,
              session.spec.agent,
              session,
            );
            if (matchedLocal) {
              void localCommands
                .execute(session, matchedLocal.invokedAs, matchedLocal.args)
                .catch((err: unknown) => {
                  request.log.warn(
                    { err, command: matchedLocal.command.name, sessionId: message.sessionId },
                    'local command execution failed',
                  );
                });
              break;
            }
          }

          // PA-136: files first, because they are the half that can fail for a
          // reason the user must hear about (an upload that expired). A prompt
          // never goes out with an attachment silently missing, so any failure
          // here refuses the whole prompt, with a visible error, before
          // anything is written or sent.
          let staged: StagedAttachment[] = [];
          try {
            staged = attachmentStaging.take(attachmentIds, attachmentPrincipal(request));
          } catch (err) {
            sendError('not_found', err instanceof Error ? err.message : 'An attached file is no longer available.', message.sessionId);
            break;
          }

          // PA-137: the rest is async — a non-claude agent's documents have
          // their text extracted as they land — so it runs in a per-connection
          // chain that keeps this tab's prompts in the order they were sent.
          const sent = message;
          promptChain = promptChain.then(async () => {
            let promptText = sent.text;
            const notes: string[] = [];
            try {
              if (sent.image) {
                const relPath = saveAttachmentToWorkspace(session.spec.cwd, sent.image);
                notes.push(attachedImageNote(relPath));
              }
              // The note is the agent's only way to learn the file exists, and
              // the one thing that survives a queued re-send (PA-11 persists the
              // text alone) — so it is added here, above `promptQueue.submit`,
              // exactly as the image note always was.
              const landed = await landSessionAttachments(
                attachmentStaging,
                session.spec.cwd,
                session.spec.agent,
                staged,
                request.log,
                app.pocket.db,
              );
              notes.push(...landed.notes);
              if (landed.attachments.length > 0) {
                request.log.info(
                  {
                    sessionId: sent.sessionId,
                    files: landed.attachments.length,
                    bytes: landed.attachments.reduce((n, f) => n + f.size, 0),
                    extracted: landed.attachments.filter((f) => f.extractedPath).length,
                  },
                  'prompt attachments landed',
                );
              }
            } catch (err) {
              // Used to be a `warn` and carry on, which sent the image with its
              // path note missing and told nobody. Now nothing is sent.
              attachmentStaging.release(staged);
              request.log.warn({ err }, 'failed to save attachment to workspace');
              sendError(
                err instanceof AttachmentError && err.code === 'forbidden' ? 'bad_message' : 'internal',
                `Could not save the attachment: ${err instanceof Error ? err.message : String(err)}`,
                sent.sessionId,
              );
              return;
            }
            if (!session.isAlive()) {
              sendError('session_not_running', 'Session is not running.', sent.sessionId);
              return;
            }
            if (notes.length > 0) {
              const block = notes.join('\n');
              promptText = promptText ? `${promptText}\n\n${block}` : block;
            }

            // PA-84 & PA-185: a voice-enabled turn asks for a spoken paraphrase
            // wrapped in `<speak>`, which `VoiceTtsService` then speaks *instead
            // of* the written reply. `agy acp` advertises
            // `_meta.antigravity.systemPrompt.append: true`, so `AgySession`
            // delivers the instruction via ACP system-prompt append right before
            // `session/prompt` (keeping `user_prompt` events and agy's
            // `transcript.jsonl` free of instruction text, and resolving
            // delivery-time voice state for queued prompts too). Every other
            // structured backend — and any older `agy` binary that does not
            // advertise the capability — keeps the per-prompt path here, above
            // `promptQueue.submit`, because a deferred prompt is re-sent from
            // its persisted text verbatim.
            const handledBySystemPrompt =
              session instanceof AgySession && session.supportsSystemPromptAppend;
            if (
              !handledBySystemPrompt &&
              config.voiceSpokenSummaryEnabled &&
              sessions.isVoiceModeEnabled(sent.sessionId)
            ) {
              promptText = appendSpokenSummaryInstruction(promptText);
            }

            // PA-199 (Round 6 C1): all human prompts flow through the single
            // `PromptQueueService.submit` chokepoint. An attached image has
            // already been written into the workspace and named in `promptText`
            // above, so deferring does not lose it, while immediate delivery
            // passes `sent.image` through.
            const outcome = promptQueue.submit(session, promptText, {
              ...(sent.image ? { image: sent.image } : {}),
              turnContext: { origin: 'human' },
            });
            if (!outcome.queued && outcome.full) {
              sendError(
                'bad_message',
                'The queue for this working tree is full while the session is resuming.',
                sent.sessionId,
              );
            } else if (!outcome.queued && !outcome.sent) {
              sendError('session_not_running', 'Session is not running.', sent.sessionId);
            }
          }).catch((err: unknown) => {
            request.log.warn({ err }, 'failed to deliver a prompt');
          });
          break;
        }

        case 'local_command': {
          const resuming = durableTurns.resumingSessionFor(message.sessionId);
          if (resuming) {
            sendError(
              'session_not_running',
              `This session is still resuming after a server restart; run /${message.name} once it is live.`,
              message.sessionId,
            );
            break;
          }
          const session = requireStructured(message.sessionId);
          if (!session) break;
          const cmd = localCommands.find(message.name, session.spec.agent, session);
          if (!cmd) {
            sendError(
              'bad_message',
              `Unknown local command /${message.name} for this session.`,
              message.sessionId,
            );
            break;
          }
          void localCommands
            .execute(session, message.name, message.args)
            .catch((err: unknown) => {
              request.log.warn(
                { err, command: message.name, sessionId: message.sessionId },
                'local command execution failed',
              );
            });
          break;
        }

        case 'queued_prompt': {
          // No `requireStructured` here: cancelling a message that is waiting
          // must keep working even if the session has since died, or the row
          // and its tree claim would be unreachable.
          if (
            message.action === 'force' &&
            promptQueue.isPromptWaitingForResume(message.promptId)
          ) {
            sendError(
              'session_not_running',
              'This session is still resuming after a server restart; your message remains queued.',
              message.sessionId,
            );
            break;
          }
          // PA-199 (Round 8 S1): prompts kept after automatic boot re-activation
          // failed are never re-activated in place; the UI hands them off via
          // "Continue in chat" (`POST /api/sessions`) or cancels them explicitly.
          if (
            message.action === 'force' &&
            promptQueue.failedReasonForPrompt(message.promptId) !== null
          ) {
            sendError(
              'session_not_running',
              'Automatic resume failed for this session. Use "Continue in chat" or cancel the kept message.',
              message.sessionId,
            );
            break;
          }
          if (!promptQueue.resolve(message.promptId, message.action)) {
            sendError(
              'not_found',
              'That queued message is no longer waiting.',
              message.sessionId,
            );
          }
          break;
        }

        case 'permission': {
          const session = requireStructured(message.sessionId);
          if (!session) break;
          const ok = session.resolvePermission(
            message.requestId,
            message.decision,
            message.message,
            message.answer,
          );
          if (!ok) {
            // Two phones can race to answer the same approval; the loser gets a
            // clear message rather than silence.
            sendError('not_found', 'That approval is no longer pending.', message.sessionId);
          }
          break;
        }

        case 'interrupt': {
          // PA-199 (Round 5 A6 / Round 6 C2 & R6-2 & Nit 1): check the boot
          // gate FIRST (before `sessions.get` / `requireStructured`), covering
          // `reactivate()`'s spawn window and sibling tabs sharing `agent_session_id`.
          const resuming = durableTurns.resumingSessionFor(message.sessionId);
          if (resuming) {
            durableTurns.cancelResuming(
              'session',
              resuming.sessionId,
              'stopped by user while resuming',
            );
            voiceTts.cancel(resuming.sessionId);
            if (message.sessionId !== resuming.sessionId) voiceTts.cancel(message.sessionId);
            break;
          }
          const session = requireStructured(message.sessionId);
          if (!session) break;
          void session.interrupt();
          // PA-20 Phase 4 (barge-in): the one explicit, non-heuristic signal
          // that this turn just ended early — there is no dedicated
          // "interrupted" `AgentEvent` to observe instead (the SDK's own
          // `notice: 'Interrupted.'` is a string match, not a real signal).
          // Stops any TTS audio already mid-synthesis for this turn from
          // reaching the browser after the user has started talking again.
          voiceTts.cancel(message.sessionId);
          break;
        }

        // PA-83 #3/#4: TTS-only stop. Deliberately does *not* call
        // `session.interrupt()` — that is the whole point of this being a
        // separate message from `interrupt` above: a "skip" voice command or
        // the composer's dedicated "stop speaking" button must silence the
        // talk-back without touching the agent's turn, which keeps
        // generating exactly as if this had never been sent.
        // `voiceTts.cancel` is what actually prevents the rest of this
        // turn's reply from being read aloud — it resets the sentence
        // chunker and cancels the pump, so no further `tts_audio` chunks are
        // emitted for this turn; without it, the *client's*
        // `TtsPlaybackQueue.stop()` alone would only mute the current
        // sentence, since its own `enqueue()` un-stops itself the instant
        // the next chunk arrives.
        case 'stop_speech': {
          const session = requireStructured(message.sessionId);
          if (!session) break;
          voiceTts.cancel(message.sessionId);
          break;
        }

        case 'voice_mode': {
          const info = sessions.find(message.sessionId);
          if (!info) {
            sendError('not_found', 'Session is no longer available on this server.', message.sessionId);
            break;
          }
          if (info.transport !== 'structured') {
            sendError('bad_message', 'This session is a terminal, not a structured agent.', message.sessionId);
            break;
          }
          if (!voiceTts.isConfigured()) {
            sendError('bad_message', 'Voice input is not configured on this server.', message.sessionId);
            break;
          }
          sessions.setVoiceModeEnabled(message.sessionId, message.enabled);
          const live = sessions.get(message.sessionId);
          if (live && live.transport === 'structured' && message.enabled) {
            voiceTts.attach(live);
          }
          // PA-83: turning the toggle *off* is a hard stop, not merely "stop
          // starting new sentences". The `attach()` listener's own
          // `isVoiceModeEnabled` gate only stops *future* `text_delta`s from
          // being chunked — the pump already holds every sentence pushed
          // before this moment and keeps synthesizing and emitting them, so
          // the reply goes on being read aloud after the user switched the
          // stream off. Cancelling here (rather than relying on the client
          // to also send `stop_speech`) is what makes this authoritative for
          // *every* tab, including one that toggled it off from elsewhere.
          if (!message.enabled) voiceTts.cancel(message.sessionId);
          voiceTts.notifyModeChanged(message.sessionId, message.enabled);
          if (!attachments.has(message.sessionId)) {
            send({ type: 'voice_mode_changed', sessionId: message.sessionId, enabled: message.enabled });
          }
          break;
        }

        case 'model': {
          const session = requireStructured(message.sessionId);
          if (!session) break;
          if (!canSetModel(session)) {
            sendError('bad_message', 'This agent does not support switching models.', message.sessionId);
            break;
          }
          void session.setModel(message.model);
          break;
        }

        case 'effort': {
          const session = requireStructured(message.sessionId);
          if (!session) break;
          if (!canSetEffort(session)) {
            sendError('bad_message', 'This agent does not support switching effort.', message.sessionId);
            break;
          }
          void session.setEffort(message.effort);
          break;
        }

        case 'mode': {
          const session = requireStructured(message.sessionId);
          if (!session) break;
          if (!canSetMode(session)) {
            sendError('bad_message', 'This agent does not support switching modes.', message.sessionId);
            break;
          }
          void session.setMode(message.mode);
          break;
        }
      }
    });

    const heartbeat = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        /* socket already closing */
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    ws.on('pong', () => {
      alive = true;
    });

    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribeQueue();
      forwardedPromptSessionIds.clear();
      // Detach only. The PTY keeps running: that is the whole point.
      for (const sessionId of [...attachments.keys()]) detachFrom(sessionId);
      for (const unregister of [...conversationWatches.values()]) unregister();
      conversationWatches.clear();
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      request.log.debug({ err }, 'websocket error');
      cleanup();
    });
  });
};
