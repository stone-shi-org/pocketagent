import { describe, expect, it, vi } from 'vitest';
import {
  resolveVoiceOwnerId,
  VoiceOwnershipRegistry,
  type VoiceSyncMessage,
  type VoiceSyncTransport,
} from './voice-owner.js';

/**
 * In-memory synchronous multi-window broadcast bus mirroring same-origin
 * `BroadcastChannel` delivery (every subscriber except the sender receives
 * each posted message).
 */
function createMemoryVoiceBus(): {
  createTransport: () => VoiceSyncTransport;
} {
  const subscribers = new Set<{ id: number; listener: (msg: VoiceSyncMessage) => void }>();
  let nextId = 0;

  return {
    createTransport: () => {
      const ownerId = ++nextId;
      return {
        post: (msg) => {
          for (const sub of [...subscribers]) {
            if (sub.id !== ownerId) {
              sub.listener(msg);
            }
          }
        },
        subscribe: (listener) => {
          const rec = { id: ownerId, listener };
          subscribers.add(rec);
          return () => {
            subscribers.delete(rec);
          };
        },
      };
    },
  };
}

describe('voice-owner cross-window coordination (PA-191 / PA-263)', () => {
  it('prefers focused visible active pane over unfocused full tab across windows', () => {
    expect(
      resolveVoiceOwnerId([
        {
          id: 'main:vo_1',
          windowId: 'main',
          active: true,
          embedded: false,
          windowVisible: true,
          windowFocused: false,
          windowLastActiveAt: 100,
        },
        {
          id: 'breakout:vo_1',
          windowId: 'breakout',
          active: true,
          embedded: true,
          windowVisible: true,
          windowFocused: true,
          windowLastActiveAt: 200,
        },
      ]),
    ).toBe('breakout:vo_1');
  });

  it('guarantees strictly one window owns voice when the same chat is open in main and breakout', () => {
    let clock = 1000;
    const bus = createMemoryVoiceBus();

    const mainRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-main',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 1000 },
      now: () => clock,
      peerTtlMs: 8000,
    });
    const breakoutRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-breakout',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: false, lastActiveAt: 900 },
      now: () => clock,
      peerTtlMs: 8000,
    });

    const mainNotify = vi.fn();
    const breakoutNotify = vi.fn();

    // 1. Main opens session:s-1 in a full desktop tab and owns voice.
    const mainHandle = mainRegistry.register(
      'session:s-1',
      { active: true, embedded: false },
      mainNotify,
    );
    expect(mainHandle.ownsVoice()).toBe(true);

    // 2. Breakout opens the same session:s-1 while user focuses the breakout window.
    clock = 2000;
    mainRegistry.setWindowState({ focused: false });
    breakoutRegistry.setWindowState({ visible: true, focused: true });
    const breakoutHandle = breakoutRegistry.register(
      'session:s-1',
      { active: true, embedded: true },
      breakoutNotify,
    );

    expect(breakoutHandle.ownsVoice()).toBe(true);
    expect(mainHandle.ownsVoice()).toBe(false);
    expect(mainNotify).toHaveBeenCalled();

    // 3. User switches OS focus to a third app (neither PocketAgent window focused);
    //    the most recently used window (breakout) keeps single ownership.
    clock = 3000;
    breakoutRegistry.setWindowState({ focused: false });
    expect(breakoutHandle.ownsVoice()).toBe(true);
    expect(mainHandle.ownsVoice()).toBe(false);

    // 4. User clicks back into the main window -> ownership transfers to main.
    clock = 4000;
    mainRegistry.setWindowState({ visible: true, focused: true });
    expect(mainHandle.ownsVoice()).toBe(true);
    expect(breakoutHandle.ownsVoice()).toBe(false);

    // 5. Even if both windows appear focused, typing/clicking in breakout claims ownership cleanly.
    clock = 5000;
    breakoutRegistry.noteUserInteraction();
    expect(breakoutHandle.ownsVoice()).toBe(true);
    expect(mainHandle.ownsVoice()).toBe(false);

    // 6. Collapsing the breakout chat panel (or entering Zen -> release) hands voice back to main.
    breakoutHandle.release();
    expect(breakoutHandle.ownsVoice()).toBe(false);
    expect(mainHandle.ownsVoice()).toBe(true);

    mainHandle.release();
  });

  it('gives voice to a visible breakout panel over an inactive background full tab in main, and vice versa when breakout hides', () => {
    let clock = 1000;
    const bus = createMemoryVoiceBus();

    const mainRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-main',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 1000 },
      now: () => clock,
    });
    const breakoutRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-breakout',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: false, lastActiveAt: 900 },
      now: () => clock,
    });

    // Main has planner:p-1 in a hidden background tab while main window is focused on another tab.
    const mainHandle = mainRegistry.register(
      'planner:p-1',
      { active: false, embedded: false },
      vi.fn(),
    );
    // Breakout is side-by-side visible showing planner:p-1 actively.
    const breakoutHandle = breakoutRegistry.register(
      'planner:p-1',
      { active: true, embedded: true },
      vi.fn(),
    );

    expect(breakoutHandle.ownsVoice()).toBe(true);
    expect(mainHandle.ownsVoice()).toBe(false);

    // When breakout window becomes hidden (minimized / occluded), main's full tab reclaims voice.
    clock = 2000;
    breakoutRegistry.setWindowState({ visible: false, focused: false });
    expect(breakoutHandle.ownsVoice()).toBe(false);
    expect(mainHandle.ownsVoice()).toBe(true);

    breakoutHandle.release();
    mainHandle.release();
  });

  it('expires crashed peer windows after peerTtlMs so ownership is never stranded', () => {
    let clock = 1000;
    const bus = createMemoryVoiceBus();

    const mainRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-main',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: false, lastActiveAt: 1000 },
      now: () => clock,
      peerTtlMs: 5000,
    });
    const breakoutRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-breakout',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 2000 },
      now: () => clock,
      peerTtlMs: 5000,
    });

    const mainNotify = vi.fn();
    const mainHandle = mainRegistry.register('session:s-2', { active: true, embedded: true }, mainNotify);
    const breakoutHandle = breakoutRegistry.register(
      'session:s-2',
      { active: true, embedded: true },
      vi.fn(),
    );

    expect(breakoutHandle.ownsVoice()).toBe(true);
    expect(mainHandle.ownsVoice()).toBe(false);

    // Simulate breakout crashing (no release/bye sent) and TTL elapsing.
    clock = 7000;
    mainNotify.mockClear();
    mainRegistry.pruneExpiredPeers();

    expect(mainHandle.ownsVoice()).toBe(true);
    expect(mainNotify).toHaveBeenCalled();

    mainHandle.release();
  });

  it('breaks exact cross-window ties deterministically so both windows agree on a single owner', () => {
    const bus = createMemoryVoiceBus();
    const regA = new VoiceOwnershipRegistry({
      windowId: 'win-a',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 100 },
      now: () => 100,
    });
    const regB = new VoiceOwnershipRegistry({
      windowId: 'win-b',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 100 },
      now: () => 100,
    });

    const hA = regA.register('planner:tie', { active: true, embedded: true }, vi.fn());
    const hB = regB.register('planner:tie', { active: true, embedded: true }, vi.fn());

    // Exactly one of the two owns voice (XOR), never both and never neither.
    expect(hA.ownsVoice() !== hB.ownsVoice()).toBe(true);

    // Unrelated chat keys in each window remain independent.
    const otherA = regA.register('planner:other-a', { active: true, embedded: true }, vi.fn());
    const otherB = regB.register('planner:other-b', { active: true, embedded: true }, vi.fn());
    expect(otherA.ownsVoice()).toBe(true);
    expect(otherB.ownsVoice()).toBe(true);

    hA.release();
    hB.release();
    otherA.release();
    otherB.release();
  });

  it('PA-318: exclusive voice claim pauses AgentPane/PlannerChatPane and yields back on release or preemptExclusive (cross-window)', () => {
    const clock = 1000;
    const bus = createMemoryVoiceBus();

    const mainRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-main',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 1000 },
      now: () => clock,
    });
    const notesBreakoutRegistry = new VoiceOwnershipRegistry({
      windowId: 'win-notes',
      transport: bus.createTransport(),
      initialWindowState: { visible: true, focused: true, lastActiveAt: 1001 },
      now: () => clock,
    });

    const agentNotify = vi.fn();
    const plannerNotify = vi.fn();
    const dictationNotify = vi.fn();

    const agentHandle = mainRegistry.register('session:s-1', { active: true, embedded: false }, agentNotify);
    const plannerHandle = mainRegistry.register('planner:c-1', { active: true, embedded: true }, plannerNotify);
    expect(agentHandle.ownsVoice()).toBe(true);
    expect(plannerHandle.ownsVoice()).toBe(true);

    // Notes breakout starts exclusive dictation -> pauses AgentPane & PlannerChatPane across windows.
    const dictationHandle = notesBreakoutRegistry.register(
      'note-dictation:local:v-1',
      { active: true, embedded: false, exclusive: true },
      dictationNotify,
    );
    expect(dictationHandle.ownsVoice()).toBe(true);
    expect(agentHandle.ownsVoice()).toBe(false);
    expect(plannerHandle.ownsVoice()).toBe(false);
    expect(agentNotify).toHaveBeenCalled();
    expect(plannerNotify).toHaveBeenCalled();

    // Main window starts live-listen -> preemptExclusive() yields Notes dictation across windows!
    dictationNotify.mockClear();
    mainRegistry.preemptExclusive();
    expect(agentHandle.ownsVoice()).toBe(true);
    expect(plannerHandle.ownsVoice()).toBe(true);
    expect(dictationHandle.ownsVoice()).toBe(false);
    expect(dictationNotify).toHaveBeenCalled();
    dictationHandle.release();

    // Starting exclusive dictation again reclaims priority, and releasing resumes AgentPane.
    const dictationHandle2 = notesBreakoutRegistry.register(
      'note-dictation:local:v-1',
      { active: true, embedded: false, exclusive: true },
      vi.fn(),
    );
    expect(dictationHandle2.ownsVoice()).toBe(true);
    expect(agentHandle.ownsVoice()).toBe(false);

    dictationHandle2.release();
    expect(agentHandle.ownsVoice()).toBe(true);
    expect(plannerHandle.ownsVoice()).toBe(true);

    agentHandle.release();
    plannerHandle.release();
  });
});
