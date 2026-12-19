import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST } from '../api/host.js';
import type { NoteDictationOptions } from '../audio/note-dictation.js';
import { VoiceOwnershipRegistry } from '../audio/voice-owner.js';
import { extractOutlineHeadings } from './outline.js';
import {
  NoteDictationSessionManager,
  resolveReadModeDictationAnchor,
  type NoteDictationControllerLike,
  type NoteDictationHostContext,
  type NoteDictationUiSnapshot,
  type ReadModeDictationTarget,
} from './useNoteDictation.js';

function createFakeEditor() {
  return {
    startDictation: vi.fn((anchor?: number) => anchor ?? 0),
    stopDictation: vi.fn(),
    appendDictationDelta: vi.fn(() => true),
    appendDictationCommit: vi.fn(() => true),
    setDictationPartial: vi.fn(),
    getDictationContextTail: vi.fn(() => 'prior text'),
  };
}

describe('PA-318: useNoteDictation lifecycle, Read->Live anchor, voice-owner, and teardown', () => {
  it('resolves Read-mode dictation anchor to active heading section end or end of note (LF and CRLF)', () => {
    const md = '# Intro\nIntro text.\n\n## Architecture\nFirst detail.\n\n## Next\nLater.';
    const headings = extractOutlineHeadings(md);

    // Active heading = Architecture -> lands right at the end of "First detail."
    const atArch = resolveReadModeDictationAnchor(md, headings, 'architecture');
    expect(md.slice(0, atArch.offset)).toBe('# Intro\nIntro text.\n\n## Architecture\nFirst detail.');
    expect(atArch.lineNumber).toBe(5);

    // Active heading = last heading -> end of note
    const atNext = resolveReadModeDictationAnchor(md, headings, 'next');
    expect(atNext.offset).toBe(md.length);

    // No active heading -> end of note
    const atEnd = resolveReadModeDictationAnchor(md, headings, null);
    expect(atEnd.offset).toBe(md.length);

    // CRLF note -> offsets match LF-normalized CM6 coordinates
    const crlf = '# One\r\nAlpha\r\n\r\n## Two\r\nBeta';
    const crlfHeadings = extractOutlineHeadings(crlf);
    const crlfTarget = resolveReadModeDictationAnchor(crlf, crlfHeadings, 'one');
    expect(crlf.replace(/\r\n/g, '\n').slice(0, crlfTarget.offset)).toBe('# One\nAlpha');
  });

  it('switches Read mode smoothly into Live mode and starts dictating at resolved anchor when CM6 mounts', async () => {
    const md = '# Plan\nItem 1\n\n## Notes\nDraft';
    const headings = extractOutlineHeadings(md);
    const fakeEditor = createFakeEditor();
    let mountedEditor: typeof fakeEditor | null = null;
    let mode: 'read' | 'live' | 'source' = 'read';
    let switchedTarget: ReadModeDictationTarget | null = null;
    const uiHistory: NoteDictationUiSnapshot[] = [];

    let createdOpts: NoteDictationOptions | null = null;
    const fakeController: NoteDictationControllerLike = {
      mode: 'live_stt_grpc',
      start: vi.fn(async () => {
        createdOpts?.onStatus?.('idle');
      }),
      stop: vi.fn(async () => {
        createdOpts?.onDelta?.(' trailing');
        createdOpts?.onEnded?.('stopped');
      }),
    };

    const registry = new VoiceOwnershipRegistry();
    const manager = new NoteDictationSessionManager({
      voiceRegistry: registry,
      unlockAudio: async () => true,
      createController: (opts) => {
        createdOpts = opts;
        return fakeController;
      },
      onUiChange: (snap) => uiHistory.push(snap),
      getContext: (): NoteDictationHostContext => ({
        endpoint: DEFAULT_HOST,
        vaultId: 'v-1',
        notePath: 'notes/plan.md',
        noteName: 'plan.md',
        isEditable: true,
        isDesktop: true,
        mode,
        isSplitActive: false,
        config: {
          available: true,
          modelRowId: 'm-grpc',
          modelLabel: 'Parakeet 120M',
          upstreamModelId: 'realtime_eou_120m-v1',
          mode: 'live_stt_grpc',
          transportLabel: 'Live Stream',
          multilingual: false,
          hasPunctuation: false,
          defaultLanguage: '',
        },
        language: '',
        selectedMicId: '',
        getDraft: () => md,
        outlineHeadings: headings,
        activeHeadingId: 'plan',
        getEditor: () => mountedEditor,
        getTextarea: () => null,
        transcribeBatch: vi.fn(async () => ({ text: '' })),
        onDraftChange: vi.fn(),
        onSwitchToLiveMode: (target) => {
          switchedTarget = target;
          mode = 'live';
        },
      }),
    });

    // Clicking Dictate in Read mode switches to Live mode first.
    manager.toggle();
    expect(mode).toBe('live');
    expect(switchedTarget).not.toBeNull();
    expect(md.slice(0, switchedTarget!.offset)).toBe('# Plan\nItem 1');
    expect(fakeController.start).not.toHaveBeenCalled();

    // CodeMirrorNoteEditor mounts and notifies ready -> pins anchor & starts controller!
    mountedEditor = fakeEditor;
    manager.notifyEditorReady('notes/plan.md');
    await Promise.resolve();

    expect(fakeEditor.startDictation).toHaveBeenCalledWith(switchedTarget!.offset);
    expect(fakeController.start).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().active).toBe(true);

    // Incoming delta routes directly into CM6 editor.
    createdOpts!.onDelta?.(' spoken');
    expect(fakeEditor.appendDictationDelta).toHaveBeenCalledWith(' spoken');

    // Clean stop flushes final text into the note before stopping CM6.
    await manager.stop();
    expect(fakeController.stop).toHaveBeenCalledTimes(1);
    expect(fakeEditor.appendDictationDelta).toHaveBeenCalledWith(' trailing');
    expect(fakeEditor.stopDictation).toHaveBeenCalled();
    expect(manager.getSnapshot().active).toBe(false);
    expect(uiHistory.length).toBeGreaterThan(0);
  });

  it('coordinates with voice-owner.ts: yields AgentPane/PlannerChatPane on start and yields back on preemptExclusive', async () => {
    const registry = new VoiceOwnershipRegistry();
    const agentChange = vi.fn();
    const plannerChange = vi.fn();
    const agentHandle = registry.register('session:s-1', { active: true, embedded: false }, agentChange);
    const plannerHandle = registry.register('planner:c-1', { active: true, embedded: true }, plannerChange);

    expect(agentHandle.ownsVoice()).toBe(true);
    expect(plannerHandle.ownsVoice()).toBe(true);

    const fakeEditor = createFakeEditor();
    let createdOpts: NoteDictationOptions | null = null;
    const stopSpy = vi.fn(async () => {
      createdOpts?.onEnded?.('stopped');
    });

    const manager = new NoteDictationSessionManager({
      voiceRegistry: registry,
      unlockAudio: async () => true,
      createController: (opts) => {
        createdOpts = opts;
        return {
          mode: 'openai_realtime',
          start: vi.fn(async () => {}),
          stop: stopSpy,
        };
      },
      onUiChange: () => {},
      getContext: () => ({
        endpoint: DEFAULT_HOST,
        vaultId: 'v-1',
        notePath: 'notes/a.md',
        noteName: 'a.md',
        isEditable: true,
        isDesktop: true,
        mode: 'live',
        isSplitActive: false,
        config: {
          available: true,
          modelRowId: 'm-rt',
          modelLabel: 'GPT-4o Realtime',
          upstreamModelId: 'gpt-4o-transcribe',
          mode: 'openai_realtime',
          transportLabel: 'Realtime',
          multilingual: true,
          hasPunctuation: true,
          defaultLanguage: 'en',
        },
        language: 'en',
        selectedMicId: '',
        getDraft: () => 'hello',
        outlineHeadings: [],
        activeHeadingId: null,
        getEditor: () => fakeEditor,
        getTextarea: () => null,
        transcribeBatch: vi.fn(async () => ({ text: '' })),
        onDraftChange: vi.fn(),
        onSwitchToLiveMode: vi.fn(),
      }),
    });

    // 1. Start note dictation -> AgentPane & PlannerChatPane lose ownership immediately!
    await manager.startNow();
    expect(agentHandle.ownsVoice()).toBe(false);
    expect(plannerHandle.ownsVoice()).toBe(false);
    expect(agentChange).toHaveBeenCalled();
    expect(plannerChange).toHaveBeenCalled();

    // 2. User turns ON live-listen in AgentPane/VaultChatPanel -> preemptExclusive() yields note dictation!
    registry.preemptExclusive();
    await Promise.resolve();
    await Promise.resolve();

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().active).toBe(false);
    expect(agentHandle.ownsVoice()).toBe(true);
    expect(plannerHandle.ownsVoice()).toBe(true);

    agentHandle.release();
    plannerHandle.release();
  });

  it('tears down cleanly on note switch, vault switch, and unmount while blocking cross-note bleed', async () => {
    const registry = new VoiceOwnershipRegistry();
    const agentHandle = registry.register('session:s-2', { active: true, embedded: false }, vi.fn());
    const fakeEditor = createFakeEditor();
    let currentNotePath: string | null = 'notes/one.md';
    let currentVaultId = 'v-1';

    let createdOpts: NoteDictationOptions | null = null;
    let resolveStop: (() => void) | null = null;
    const stopSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = () => {
            createdOpts?.onEnded?.('stopped');
            resolve();
          };
        }),
    );

    const manager = new NoteDictationSessionManager({
      voiceRegistry: registry,
      unlockAudio: async () => true,
      createController: (opts) => {
        createdOpts = opts;
        return {
          mode: 'batch',
          start: vi.fn(async () => {}),
          stop: stopSpy,
        };
      },
      onUiChange: () => {},
      getContext: () => ({
        endpoint: DEFAULT_HOST,
        vaultId: currentVaultId,
        notePath: currentNotePath,
        noteName: currentNotePath ?? '',
        isEditable: true,
        isDesktop: true,
        mode: 'live',
        isSplitActive: false,
        config: {
          available: true,
          modelRowId: 'm-batch',
          modelLabel: 'Whisper',
          upstreamModelId: 'whisper-large-v3',
          mode: 'batch',
          transportLabel: 'VAD',
          multilingual: true,
          hasPunctuation: true,
          defaultLanguage: '',
        },
        language: '',
        selectedMicId: '',
        getDraft: () => '',
        outlineHeadings: [],
        activeHeadingId: null,
        getEditor: () => fakeEditor,
        getTextarea: () => null,
        transcribeBatch: vi.fn(async () => ({ text: '' })),
        onDraftChange: vi.fn(),
        onSwitchToLiveMode: vi.fn(),
      }),
    });

    await manager.startNow();
    expect(agentHandle.ownsVoice()).toBe(false);

    // Note switches abruptly to another note -> triggers stop and prevents late commit from landing in note two!
    currentNotePath = 'notes/two.md';
    manager.onNoteOrVaultChanged();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    createdOpts!.onCommit?.('late chunk from note one');
    expect(fakeEditor.appendDictationCommit).not.toHaveBeenCalled();

    resolveStop!();
    await Promise.resolve();
    await Promise.resolve();
    expect(agentHandle.ownsVoice()).toBe(true);

    // Start again, then unmount (dispose) -> tears down controller & releases voice ownership!
    stopSpy.mockClear();
    currentVaultId = 'v-2';
    await manager.startNow();
    expect(agentHandle.ownsVoice()).toBe(false);

    manager.dispose();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    resolveStop!();
    await Promise.resolve();
    await Promise.resolve();
    expect(agentHandle.ownsVoice()).toBe(true);

    agentHandle.release();
  });
});
