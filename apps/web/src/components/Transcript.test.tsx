import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { emptyTranscript, type TurnNode } from '../agent/transcript.js';
import {
  Transcript,
  computeActiveStickyTops,
  computeStickyTurnIndices,
  promptHasHiddenContent,
  transcriptToMarkdown,
} from './Transcript.js';
import { FollowUpChips } from './FollowUpChips.js';
import { promptHeadlineParts } from '../agent/prompt-headline.js';

describe('transcriptToMarkdown', () => {
  it('converts turns into markdown format', () => {
    const historyTurns: TurnNode[] = [
      {
        key: 'turn-1',
        prompt: { type: 'text', key: 'p1', role: 'user', text: 'Hello world', streaming: false },
        leaves: [
          { type: 'text', key: 'a1', role: 'assistant', text: 'Hello! How can I help you today?', streaming: false },
        ],
      },
    ];
    const liveTurns: TurnNode[] = [
      {
        key: 'turn-2',
        prompt: { type: 'text', key: 'p2', role: 'user', text: 'Run bash', streaming: false },
        leaves: [
          {
            type: 'tool',
            key: 't1',
            toolUseId: 'tu-1',
            name: 'bash',
            summary: 'Run bash echo hi',
            filePath: null,
            input: {},
            result: 'hi\n',
            resultTruncated: false,
            isError: false,
            awaitingApproval: false,
            denied: false,
          },
          { type: 'text', key: 'a2', role: 'assistant', text: 'Done.', streaming: false },
        ],
      },
    ];

    const md = transcriptToMarkdown(historyTurns, liveTurns);
    expect(md).toContain('### User\n\nHello world');
    expect(md).toContain('### Assistant\n\nHello! How can I help you today?');
    expect(md).toContain('### User\n\nRun bash');
    expect(md).toContain('> **Tool:** `Run bash echo hi`');
    expect(md).toContain('Done.');
    expect(md).toContain('---');
  });

  it('handles empty turns gracefully', () => {
    expect(transcriptToMarkdown([], [])).toBe('');
  });

  it('cleans compaction error messages when exporting to markdown', () => {
    const turns: TurnNode[] = [
      {
        key: 'turn-1',
        prompt: { type: 'text', key: 'p1', role: 'user', text: 'Hello', streaming: false },
        leaves: [
          {
            type: 'text',
            key: 'a1',
            role: 'assistant',
            text: 'Prompt is too long · automatic compaction failed: API Error: 400 No target in combo agent-local-medium has confirmed vision support for this image request',
            streaming: false,
          },
        ],
      },
    ];
    const md = transcriptToMarkdown([], turns);
    expect(md).toContain(
      '### Assistant\n\nAutomatic compaction failed: API Error: 400 No target in combo agent-local-medium has confirmed vision support for this image request',
    );
    expect(md).not.toContain('Prompt is too long');
  });
});

describe('Transcript component', () => {
  const emptyState = emptyTranscript();

  it('renders log role and aria-label', () => {
    const html = renderToStaticMarkup(<Transcript state={emptyState} />);
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-label="Conversation transcript"');
  });

  it('renders default empty state message when no starter prompts provided', () => {
    const html = renderToStaticMarkup(<Transcript state={emptyState} />);
    expect(html).toContain('Send a prompt to start the conversation.');
    expect(html).not.toContain('starter-prompts');
  });

  it('renders starter prompt chips in empty state when provided with onSelectPrompt', () => {
    const starters = [
      { label: 'Check git status', prompt: 'Check git status' },
      { label: 'Run tests', prompt: 'Run the whole test suite and summarise every failure' },
      { label: 'Fix linter errors', prompt: 'Fix linter errors' },
    ];
    const html = renderToStaticMarkup(
      <Transcript
        state={emptyState}
        starterPrompts={starters}
        onSelectPrompt={() => {}}
      />,
    );
    expect(html).toContain('class="starter-prompts"');
    expect(html).toContain('Check git status');
    expect(html).toContain('Run tests');
    expect(html).toContain('Fix linter errors');
    // The chip shows the label; a longer prompt is only its tooltip.
    expect(html).toContain('title="Run the whole test suite and summarise every failure"');
    expect(html).toContain('>Run tests</button>');
  });

  it('renders sent note/selection chips and dual note + diff actions for both coding and Pocket Agent turns (PA-191)', async () => {
    const { appendNoteContextToPrompt } = await import('@pocketagent/protocol');
    const { applyEvents } = await import('../agent/transcript.js');

    // Coding-agent turn (derives changed files from Edit tool calls; no Undo button)
    const codingState = applyEvents(emptyTranscript(), [
      {
        kind: 'user_prompt',
        id: 'u1',
        text: appendNoteContextToPrompt('Fix heading', {
          notePath: 'Projects/Plan.md',
          selection: {
            notePath: 'Projects/Plan.md',
            text: '# Old Heading',
            startLine: 1,
            endLine: 1,
          },
        }),
      },
      {
        kind: 'tool_use',
        id: 'tu1',
        name: 'Edit',
        summary: 'Edit Plan.md',
        filePath: '/vault/Projects/Plan.md',
        input: { old_string: '# Old Heading', new_string: '# New Heading' },
      },
      { kind: 'tool_result', id: 'tr1', toolUseId: 'tu1', content: 'ok', truncated: false, isError: false },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 1200,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
      },
    ]);

    const codingHtml = renderToStaticMarkup(
      <Transcript
        state={codingState}
        vaultRootPath="/vault"
        onOpenChangedFileNote={() => {}}
        onOpenChangedFileDiff={() => {}}
      />,
    );
    expect(codingHtml).toContain('aria-label="Note context sent"');
    expect(codingHtml).toContain('Plan.md');
    expect(codingHtml).toContain('L1');
    expect(codingHtml).toContain('Changed 1 file');
    expect(codingHtml).toContain('Projects/Plan.md');
    expect(codingHtml).toContain('>Diff</button>');
    expect(codingHtml).not.toContain('Undo this turn');

    // Pocket Agent turn (uses TurnCompleteEvent.changedFiles + Undo this turn)
    const pocketState = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u2', text: 'Update summary' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 900,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn-42',
        changedFiles: [
          {
            workspaceId: 'vault-1',
            relPath: 'Welcome.md',
            versionId: 'ver-9',
            action: 'modified',
            summary: 'Updated intro',
            tombstone: false,
          },
        ],
      },
    ]);

    const pocketHtml = renderToStaticMarkup(
      <Transcript
        state={pocketState}
        onUndoTurn={() => {}}
        onOpenChangedFileNote={() => {}}
        onOpenChangedFileDiff={() => {}}
      />,
    );
    expect(pocketHtml).toContain('Changed 1 file');
    expect(pocketHtml).toContain('Welcome.md');
    expect(pocketHtml).toContain('>Diff</button>');
    expect(pocketHtml).toContain('Undo this turn');
  });

  it('renders full single-line prompts beyond 80 chars without JS truncation so CSS clips to panel width', async () => {
    const { applyEvents } = await import('../agent/transcript.js');
    const longSingleLine =
      "improvement on note editor UI, let's add line number at left col when in live/source mode (no need display in read mode)";
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: longSingleLine },
    ]);

    const html = renderToStaticMarkup(<Transcript state={state} />);
    expect(html).toContain(longSingleLine.replace(/'/g, '&#x27;'));
    expect(html).not.toContain('live/s…');
    expect(
      promptHasHiddenContent(
        { type: 'text', key: 'p1', role: 'user', text: longSingleLine, streaming: false },
        promptHeadlineParts(longSingleLine),
      ),
    ).toBe(false);
  });

  it('marks multiline, note-context, and webhook prompts as always expandable', async () => {
    const { applyEvents } = await import('../agent/transcript.js');
    const multiline = 'First line\nSecond line';
    const webhookPrompt = 'Issue: PA-42\nSummary: Fix prompt headline width handling';
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: multiline },
      { kind: 'user_prompt', id: 'u2', text: webhookPrompt },
    ]);

    const html = renderToStaticMarkup(<Transcript state={state} />);
    expect(html).toContain('aria-label="Expand prompt"');
    expect(
      promptHasHiddenContent(
        { type: 'text', key: 'p1', role: 'user', text: multiline, streaming: false },
        promptHeadlineParts(multiline),
      ),
    ).toBe(true);
    expect(
      promptHasHiddenContent(
        { type: 'text', key: 'p2', role: 'user', text: webhookPrompt, streaming: false },
        promptHeadlineParts(webhookPrompt),
      ),
    ).toBe(true);
  });

  it('renders a single unified glass back panel hidden until pills dock instead of per-turn glass anchors', async () => {
    const { applyEvents } = await import('../agent/transcript.js');
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'First prompt' },
      { kind: 'user_prompt', id: 'u2', text: 'Second prompt' },
    ]);

    const html = renderToStaticMarkup(<Transcript state={state} />);
    expect(html).toContain('class="transcript-glass-panel"');
    expect(html).not.toContain('transcript-glass-panel visible');
    expect(html).toContain('class="turn-header pinned"');
    expect(html).not.toContain('turn-header pinned docked');
    expect(html).not.toContain('prompt-glass-anchor');
    expect(html).not.toContain('class="prompt-glass"');
  });

  it('renders FollowUpChips only on the latest completed turn and disables them while busy (PA-240)', async () => {
    const { applyEvents } = await import('../agent/transcript.js');
    const singleCompletedState = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'Summarize the design' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 250,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn_1',
      },
      {
        kind: 'turn_suggestions',
        turnId: 'turn_1',
        suggestions: ['Show an example', 'Turn into a checklist'],
      },
    ]);

    const readyHtml = renderToStaticMarkup(
      <Transcript state={singleCompletedState} onSelectPrompt={() => {}} />,
    );
    expect(readyHtml).toContain('aria-label="Follow-up suggestions"');
    expect(readyHtml).toContain('Show an example');
    expect(readyHtml).toContain('Turn into a checklist');
    expect(readyHtml).not.toContain('disabled=""');

    // Busy (e.g. click in flight before user_prompt lands): chips stay rendered but disabled.
    const busyHtml = renderToStaticMarkup(
      <Transcript state={singleCompletedState} busy onSelectPrompt={() => {}} />,
    );
    expect(busyHtml).toContain('disabled="" class="followup-chip"');

    // Once a follow-up turn starts, historical turn chips clear so only the latest turn shows chips.
    const followUpStartedState = applyEvents(singleCompletedState, [
      { kind: 'user_prompt', id: 'u2', text: 'Show an example' },
    ]);
    const clearedHtml = renderToStaticMarkup(
      <Transcript state={followUpStartedState} onSelectPrompt={() => {}} />,
    );
    expect(clearedHtml).not.toContain('followup-chips');

    // When the follow-up turn finishes without suggestions, Turn 1's chips stay hidden.
    const twoCompletedTurnsState = applyEvents(followUpStartedState, [
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 180,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn_2',
      },
    ]);
    const secondDoneHtml = renderToStaticMarkup(
      <Transcript state={twoCompletedTurnsState} onSelectPrompt={() => {}} />,
    );
    expect(secondDoneHtml).not.toContain('followup-chips');
  });

  it('FollowUpChips renders nothing when empty and invokes onPick on click', () => {
    expect(renderToStaticMarkup(<FollowUpChips suggestions={[]} onPick={() => {}} />)).toBe('');

    const onPick = vi.fn();
    const element = FollowUpChips({
      suggestions: ['Compare tradeoffs', 'Write tests'],
      onPick,
      disabled: false,
    });
    expect(element).not.toBeNull();
    const buttons = (element as unknown as { props: { children: Array<{ props: { onClick: () => void } }> } }).props
      .children;
    buttons[0]!.props.onClick();
    buttons[1]!.props.onClick();
    expect(onPick).toHaveBeenNthCalledWith(1, 'Compare tradeoffs');
    expect(onPick).toHaveBeenNthCalledWith(2, 'Write tests');
  });

  it('stacks up to three sticky prompt pills with cumulative offsets instead of overlapping at top 0', () => {
    const promptTurnIndices = [0, 1, 2, 3];
    const heights = [40, 40, 44, 38];
    const relTops = new Map<number, number>([
      [0, -900],
      [1, 10],
      [2, 58],
      [3, 110],
    ]);

    const sticky = computeStickyTurnIndices(promptTurnIndices, relTops, heights);
    expect([...sticky]).toEqual([1, 2, 3]);

    const tops = computeActiveStickyTops(promptTurnIndices, sticky, heights);
    expect(tops.get(1)).toBe(0);
    expect(tops.get(2)).toBe(48); // 40 + 8
    expect(tops.get(3)).toBe(100); // 48 + 44 + 8
  });

  it('uses the active sliding window height on long transcripts so lower turns do not evict docked pills', () => {
    const promptTurnIndices = Array.from({ length: 12 }, (_, i) => i);
    const heights = Array.from({ length: 12 }, () => 40);
    // Turns 0..5 scrolled above, turns 6..8 docked at top, turn 9 still 350px down the viewport.
    const relTops = new Map<number, number>([
      [0, -3000],
      [1, -2500],
      [2, -2000],
      [3, -1500],
      [4, -1000],
      [5, -500],
      [6, 10],
      [7, 58],
      [8, 106],
      [9, 350],
      [10, 600],
      [11, 900],
    ]);

    const sticky = computeStickyTurnIndices(promptTurnIndices, relTops, heights);
    expect([...sticky]).toEqual([6, 7, 8]);
  });

  it('returns no sticky turns when headers sit below the top threshold (e.g. iOS top bounce)', () => {
    const promptTurnIndices = [0, 1, 2, 3];
    const heights = [40, 40, 40, 40];
    const relTops = new Map<number, number>([
      [0, 24],
      [1, 320],
      [2, 620],
      [3, 920],
    ]);

    const sticky = computeStickyTurnIndices(promptTurnIndices, relTops, heights);
    expect([...sticky]).toEqual([]);
  });
});
