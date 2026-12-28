import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearningNoteContext } from '@pocketagent/protocol';
import {
  buildOfflineNoteSyncPayload,
  installOfflineNotesResyncReset,
  resetOfflineNotesSyncState,
  subscribeOfflineNotesResync,
  syncNativeOfflineNote,
} from './offline-cache.js';
import {
  MAX_OFFLINE_NOTE_MARKDOWN_BYTES,
  MAX_OFFLINE_NOTE_PAYLOAD_BYTES,
  NATIVE_OFFLINE_NOTES_RESYNC_EVENT,
  hasUnpairedSurrogate,
  utf8ByteLength,
  type NativeOfflineNoteSyncPayload,
  type PocketAgentNativeBridge,
} from '../native-bridge.js';

function installMockNativeBridge(offlineNotesEnabled: boolean) {
  const target = new EventTarget();
  const addSpy = vi.spyOn(target, 'addEventListener');
  const removeSpy = vi.spyOn(target, 'removeEventListener');
  const syncOfflineNote = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ipados',
    appVersion: '0.1.0',
    serverId: 'srv-uuid-1',
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: true,
      audioSession: true,
      pencilKit: false,
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight: false,
      haptics: true,
      nativeChrome: true,
      quickLook: false,
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: offlineNotesEnabled,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
      liveTextScanner: false,
      pipStatusMonitor: false,
      diffViewer: false,
      terminalControls: false,
    },
    setAudioActive: () => {},
    notify: () => {},
    openWindow: () => {},
    setTerminalFocused: () => {},
    openServerSwitcher: () => {},
    syncOfflineNote,
  };
  const win = {
    __pocketAgentNative: bridge,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  (globalThis as unknown as { window: unknown }).window = win;
  return { syncOfflineNote, win, addSpy, removeSpy };
}

describe('offline-cache note sync helper (PA-352)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetOfflineNotesSyncState();
  });

  afterEach(() => {
    resetOfflineNotesSyncState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  it('builds validated Markdown + Knowledge Studio payloads and rejects non-Markdown or .obsidian paths', () => {
    const learningContext: LearningNoteContext = {
      path: 'curriculum/02-deep-learning/01-backprop.md',
      title: 'Backpropagation & MLPs',
      docType: 'lesson',
      track: '02-deep-learning',
      trackTitle: 'Deep Learning',
      order: 1,
      mastery: 2,
      lastReviewed: '2026-12-20',
      nextReview: '2026-12-27',
      due: false,
      overdueDays: 0,
      unlocked: true,
      prereqs: [],
      dependentLessons: [],
      referencingPages: [],
      referencedLessons: [],
    };

    const payload = buildOfflineNoteSyncPayload({
      serverId: 'srv-uuid-1',
      hostId: 'dev01',
      vaultId: 'vault-ml',
      vaultName: 'ML Wiki',
      doc: {
        path: 'curriculum/02-deep-learning/01-backprop.md',
        content: '# Backpropagation\n\n- [ ] Derive chain rule',
        version: 'abcdef0123456789abcdef0123456789',
        mtimeMs: 1_735_150_000_000,
      },
      learningContext,
    });

    expect(payload).toEqual({
      serverId: 'srv-uuid-1',
      hostId: 'dev01',
      vaultId: 'vault-ml',
      vaultName: 'ML Wiki',
      path: 'curriculum/02-deep-learning/01-backprop.md',
      title: 'Backpropagation & MLPs',
      markdown: '# Backpropagation\n\n- [ ] Derive chain rule',
      version: 'abcdef0123456789abcdef0123456789',
      mastery: 2,
      lastReviewed: '2026-12-20',
      nextReview: '2026-12-27',
      track: '02-deep-learning',
      trackTitle: 'Deep Learning',
      updatedAt: 1_735_150_000_000,
    });

    // Rejects non-Markdown and hidden obsidian/traversal paths
    for (const badPath of ['notes.txt', '.obsidian/workspace.md', '../escape.md']) {
      expect(
        buildOfflineNoteSyncPayload({
          serverId: 'srv-uuid-1',
          vaultId: 'vault-ml',
          doc: {
            path: badPath,
            content: 'hello',
            version: 'abcdef0123456789',
            mtimeMs: 1_735_150_000_000,
          },
        }),
      ).toBeNull();
    }

    // Large emoji Markdown is trimmed safely by code point within 56 KB markdown & 64 KB JSON
    const huge = buildOfflineNoteSyncPayload({
      serverId: 'srv-uuid-1',
      vaultId: 'vault-ml',
      doc: {
        path: 'big.md',
        content: '🧪'.repeat(20_000),
        version: 'abcdef0123456789',
        mtimeMs: 1_735_150_000_000,
      },
    });
    expect(huge).not.toBeNull();
    expect(huge!.truncated).toBe(true);
    expect(hasUnpairedSurrogate(huge!.markdown)).toBe(false);
    expect(utf8ByteLength(huge!.markdown)).toBeLessThanOrEqual(MAX_OFFLINE_NOTE_MARKDOWN_BYTES);
    expect(
      utf8ByteLength(JSON.stringify({ type: 'syncOfflineNote', ...huge })),
    ).toBeLessThanOrEqual(MAX_OFFLINE_NOTE_PAYLOAD_BYTES);
  });

  it('is a strict no-op in regular browsers and resyncs cleanly via ref-counted listeners when enabled', () => {
    const disabled = installMockNativeBridge(false);
    const unsubDisabled = installOfflineNotesResyncReset();
    expect(
      syncNativeOfflineNote({
        vaultId: 'v1',
        doc: { path: 'a.md', content: '# A', version: 'abcdef0123456789', mtimeMs: 1000 },
      }),
    ).toBe(false);
    expect(disabled.syncOfflineNote).not.toHaveBeenCalled();
    expect(disabled.addSpy).not.toHaveBeenCalled();
    unsubDisabled();

    const enabled = installMockNativeBridge(true);
    const input = {
      vaultId: 'v1',
      vaultName: 'Notes',
      doc: { path: 'a.md', content: '# A', version: 'abcdef0123456789', mtimeMs: 1000 },
    };

    const unsubApp = installOfflineNotesResyncReset();
    const unsubPage = subscribeOfflineNotesResync(() => {
      syncNativeOfflineNote(input);
    });
    expect(enabled.addSpy).toHaveBeenCalledTimes(1);

    expect(syncNativeOfflineNote(input)).toBe(true);
    expect(syncNativeOfflineNote(input)).toBe(false); // deduplicated
    expect(enabled.syncOfflineNote).toHaveBeenCalledTimes(1);
    expect(
      (enabled.syncOfflineNote.mock.calls[0]![0] as NativeOfflineNoteSyncPayload).title,
    ).toBe('a');

    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_OFFLINE_NOTES_RESYNC_EVENT, { detail: { reason: 'enabled' } }),
    );
    expect(enabled.syncOfflineNote).toHaveBeenCalledTimes(2);

    unsubPage();
    expect(enabled.removeSpy).not.toHaveBeenCalled();
    unsubApp();
    expect(enabled.removeSpy).toHaveBeenCalledTimes(1);
  });
});
