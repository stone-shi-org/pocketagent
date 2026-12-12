import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  NoteAnnotation,
  NoteSelectionAnchor,
  PermissionRequestEvent,
} from '@pocketagent/protocol';
import type * as MarkdownModule from '../../agent/markdown.js';

vi.mock('../../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof MarkdownModule>('../../agent/markdown.js');
  return {
    ...actual,
    renderMarkdown: actual.markdownToHtml,
  };
});

import {
  buildAskAiAnnotationPayload,
  computeAskAiPopoverDefaults,
  resolveAnnotatedJumpAction,
  resolveTurnSelectionAnchor,
  stripAssistantSuggestions,
  type TurnAnchorLike,
} from './ask-ai-helpers.js';
import { AskAiAnnotatePopover } from './AskAiAnnotatePopover.js';
import { annotationPreviewFromToolInput } from './NoteAnnotationApprovalPreview.js';
import { ApprovalSheet } from '../ApprovalSheet.js';
import { Transcript } from '../Transcript.js';
import { applyEvents, emptyTranscript } from '../../agent/transcript.js';

function makeAnchor(over: Partial<NoteSelectionAnchor> = {}): NoteSelectionAnchor {
  return {
    vaultId: 'vault-1',
    notePath: 'Systems/Consistent Hashing.md',
    noteTitle: 'Consistent Hashing.md',
    exact: 'virtual nodes',
    prefix: 'Adding ',
    suffix: ' reduces variance',
    startOffset: 7,
    endOffset: 20,
    headingAnchor: 'ring-balance',
    headingLabel: 'Ring Balance',
    ...over,
  };
}

function makeAnnotation(over: Partial<NoteAnnotation> = {}): NoteAnnotation {
  return {
    id: '01J00000000000000000000001',
    kind: 'callout',
    anchorType: 'text',
    color: 'blue',
    calloutStyle: 'definition',
    displayMode: 'popover',
    matchAll: false,
    title: 'virtual nodes',
    body: 'Multiple ring tokens per physical shard.',
    quote: {
      exact: 'virtual nodes',
      prefix: 'Adding ',
      suffix: ' reduces variance',
    },
    startOffset: 7,
    endOffset: 20,
    headingAnchor: 'ring-balance',
    targetRef: null,
    source: 'ask_ai',
    chatId: 'chat-1',
    aiModel: 'gpt-5',
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...over,
  };
}

describe('PA-284: Ask AI → Annotate resolution & helpers', () => {
  it('resolves direct reply, same-note follow-up within last 3 user turns, and hides otherwise', () => {
    const anchorA = makeAnchor();
    const anchorOther = makeAnchor({ notePath: 'Systems/Raft.md', exact: 'election timeout' });

    const turns: TurnAnchorLike[] = [
      { prompt: { text: 'Explain virtual nodes', selectionAnchor: anchorA } },
      { prompt: { text: 'Follow-up 1 (user turn 2)' } },
      { prompt: { text: 'Follow-up 2 (user turn 3)' } },
      { prompt: { text: 'Follow-up 3 (user turn 4 — outside window)' } },
    ];

    // Direct reply (turn 0)
    const direct = resolveTurnSelectionAnchor(turns, 0, {
      activeVaultId: 'vault-1',
      activeNotePath: anchorA.notePath,
    });
    expect(direct).toEqual({ anchor: anchorA, isFollowUp: false, userTurnIndex: 0 });

    // Direct reply works even if the user switched to another note
    const directOtherNote = resolveTurnSelectionAnchor(turns, 0, {
      activeVaultId: 'vault-1',
      activeNotePath: 'Systems/Other.md',
    });
    expect(directOtherNote).toEqual({ anchor: anchorA, isFollowUp: false, userTurnIndex: 0 });

    // Follow-up within last 3 user turns on the SAME note (turns 1 and 2)
    const follow1 = resolveTurnSelectionAnchor(turns, 1, {
      activeVaultId: 'vault-1',
      activeNotePath: anchorA.notePath,
    });
    expect(follow1).toEqual({ anchor: anchorA, isFollowUp: true, userTurnIndex: 0 });

    const follow2 = resolveTurnSelectionAnchor(turns, 2, {
      activeVaultId: 'vault-1',
      activeNotePath: anchorA.notePath,
    });
    expect(follow2).toEqual({ anchor: anchorA, isFollowUp: true, userTurnIndex: 0 });

    // Follow-up hidden when on a different note
    expect(
      resolveTurnSelectionAnchor(turns, 1, {
        activeVaultId: 'vault-1',
        activeNotePath: 'Systems/Other.md',
      }),
    ).toBeNull();

    // Follow-up hidden beyond 3 user turns (turn 3 is 4th user turn)
    expect(
      resolveTurnSelectionAnchor(turns, 3, {
        activeVaultId: 'vault-1',
        activeNotePath: anchorA.notePath,
      }),
    ).toBeNull();

    // Does NOT skip past an earlier turn anchored to a different note
    const mixedTurns: TurnAnchorLike[] = [
      { prompt: { text: 'About A', selectionAnchor: anchorA } },
      { prompt: { text: 'About Raft', selectionAnchor: anchorOther } },
      { prompt: { text: 'Follow-up while viewing A' } },
    ];
    expect(
      resolveTurnSelectionAnchor(mixedTurns, 2, {
        activeVaultId: 'vault-1',
        activeNotePath: anchorA.notePath,
      }),
    ).toBeNull();

    // Non-selection conversation -> hidden
    expect(
      resolveTurnSelectionAnchor([{ prompt: { text: 'Hello' } }], 0, {
        activeVaultId: 'vault-1',
        activeNotePath: anchorA.notePath,
      }),
    ).toBeNull();
  });

  it('strips trailing suggestion blocks and spoken summaries from reply body', () => {
    expect(
      stripAssistantSuggestions(
        'Virtual nodes distribute keys evenly.\n\n:::suggestions\n- Ask about replication\n- Compare with rendezvous hashing\n:::',
      ),
    ).toBe('Virtual nodes distribute keys evenly.');

    expect(
      stripAssistantSuggestions(
        'Virtual nodes distribute keys evenly.\n\n**Suggested follow-ups:**\n- How many vnodes per node?\n- What about memory overhead?\n',
      ),
    ).toBe('Virtual nodes distribute keys evenly.');

    expect(
      stripAssistantSuggestions('Answer body.<speak>Spoken version</speak>'),
    ).toBe('Answer body.');
  });

  it('computes Ask AI popover defaults and builds ask_ai payload accurately', () => {
    const shortDefaults = computeAskAiPopoverDefaults('virtual nodes');
    expect(shortDefaults.isShortTerm).toBe(true);
    expect(shortDefaults.canMatchAll).toBe(true);
    expect(shortDefaults.calloutStyle).toBe('definition');
    expect(shortDefaults.displayMode).toBe('popover');
    expect(shortDefaults.title).toBe('virtual nodes');
    expect(shortDefaults.defaultCalloutColor).toBe('blue');
    expect(shortDefaults.defaultRemarkColor).toBe('yellow');

    const longDefaults = computeAskAiPopoverDefaults(
      'Adding virtual nodes reduces variance across shards when nodes join or leave the ring.',
    );
    expect(longDefaults.isShortTerm).toBe(false);
    expect(longDefaults.canMatchAll).toBe(false);
    expect(longDefaults.calloutStyle).toBe('note');
    expect(longDefaults.title).toBe('');

    const anchor = makeAnchor();
    const calloutPayload = buildAskAiAnnotationPayload({
      anchor,
      baseVersion: 'abc12345',
      kind: 'callout',
      color: 'blue',
      calloutStyle: 'definition',
      displayMode: 'inline',
      matchAll: true,
      title: 'Virtual Nodes',
      body: 'Spreads load evenly.',
      chatId: 'chat-99',
      aiModel: 'claude-sonnet-4-5',
    });
    expect(calloutPayload).toMatchObject({
      path: anchor.notePath,
      baseVersion: 'abc12345',
      kind: 'callout',
      color: 'blue',
      calloutStyle: 'definition',
      displayMode: 'inline',
      matchAll: true,
      title: 'Virtual Nodes',
      body: 'Spreads load evenly.',
      source: 'ask_ai',
      chatId: 'chat-99',
      aiModel: 'claude-sonnet-4-5',
      startOffset: 7,
      endOffset: 20,
      headingAnchor: 'ring-balance',
    });

    const remarkPayload = buildAskAiAnnotationPayload({
      anchor,
      baseVersion: null,
      kind: 'remark',
      color: 'yellow',
      calloutStyle: 'definition',
      displayMode: 'inline',
      matchAll: true,
      title: 'Ignored for remark',
      body: 'Margin note',
      chatId: 'chat-99',
      aiModel: 'claude-sonnet-4-5',
    });
    expect(remarkPayload.kind).toBe('remark');
    expect(remarkPayload.calloutStyle).toBeNull();
    expect(remarkPayload.displayMode).toBe('popover');
    expect(remarkPayload.matchAll).toBe(false);
    expect(remarkPayload.title).toBeNull();
    expect(remarkPayload.source).toBe('ask_ai');
  });

  it('resolves Annotated button jump action: focus on same note, navigate with heading otherwise', () => {
    const anchor = makeAnchor();
    const ann = makeAnnotation();

    expect(
      resolveAnnotatedJumpAction({
        annotation: ann,
        anchor,
        activeVaultId: 'vault-1',
        activeNotePath: anchor.notePath,
      }),
    ).toEqual({ type: 'focus', annotation: ann });

    expect(
      resolveAnnotatedJumpAction({
        annotation: ann,
        anchor,
        activeVaultId: 'vault-1',
        activeNotePath: 'Systems/Other.md',
      }),
    ).toEqual({
      type: 'navigate',
      notePath: anchor.notePath,
      headingAnchor: 'ring-balance',
    });
  });
});

describe('PA-284: SSR rendering of AskAiAnnotatePopover, Transcript Annotate button, and ApprovalSheet preview', () => {
  it('renders AskAiAnnotatePopover with Callout default, follow-up label, and stripped reply body', () => {
    const fakeApi = {
      listNoteAnnotations: vi.fn(),
      createNoteAnnotation: vi.fn(),
    };
    const html = renderToStaticMarkup(
      <AskAiAnnotatePopover
        api={fakeApi}
        anchor={makeAnchor()}
        isFollowUp={true}
        initialBody={'Explains vnodes cleanly.\n\n:::suggestions\n- More?\n:::'}
        chatId="chat-1"
        aiModel="model-1"
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="ask-ai-annotate-popover"');
    expect(html).toContain('Attach to “virtual nodes” from earlier');
    expect(html).toContain('aria-pressed="true" data-testid="ask-ai-kind-callout"');
    expect(html).toContain('Explains vnodes cleanly.');
    expect(html).not.toContain(':::suggestions');
  });

  it('renders Annotate button in Transcript for direct & follow-up replies, hides without anchor, and flips to ✓ Annotated', () => {
    const anchor = makeAnchor();
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'Explain virtual nodes', selectionAnchor: anchor },
      { kind: 'text', id: 'a1', text: 'Virtual nodes balance the ring.' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 10,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
      },
      { kind: 'user_prompt', id: 'u2', text: 'Give an example' },
      { kind: 'text', id: 'a2', text: '150 tokens per server.' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 10,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
      },
    ]);

    const htmlWithButtons = renderToStaticMarkup(
      <Transcript
        state={state}
        activeVaultId="vault-1"
        activeNotePath={anchor.notePath}
        onAnnotateReply={() => undefined}
        onClickAnnotatedReply={() => undefined}
      />,
    );
    // Both direct reply and same-note follow-up get Annotate buttons
    const annotateMatches = htmlWithButtons.match(/data-testid="ask-ai-annotate-btn"/g) ?? [];
    expect(annotateMatches).toHaveLength(2);
    expect(htmlWithButtons).toContain('Attach to “virtual nodes” from earlier');

    // Flipping first reply to annotated renders ✓ Annotated
    const firstAssistantKey = state.items.find((i) => i.type === 'text' && i.role === 'assistant')!.key;
    const htmlAnnotated = renderToStaticMarkup(
      <Transcript
        state={state}
        activeVaultId="vault-1"
        activeNotePath={anchor.notePath}
        annotatedByItemKey={{ [firstAssistantKey]: { annotation: makeAnnotation(), anchor } }}
        onAnnotateReply={() => undefined}
        onClickAnnotatedReply={() => undefined}
      />,
    );
    expect(htmlAnnotated).toContain('data-testid="ask-ai-annotated-btn"');
    expect(htmlAnnotated).toContain('✓ Annotated');

    // Non-selection conversation hides Annotate completely
    const plainState = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u3', text: 'Hello' },
      { kind: 'text', id: 'a3', text: 'Hi there.' },
    ]);
    const htmlPlain = renderToStaticMarkup(
      <Transcript
        state={plainState}
        activeVaultId="vault-1"
        activeNotePath={anchor.notePath}
        onAnnotateReply={() => undefined}
      />,
    );
    expect(htmlPlain).not.toContain('ask-ai-annotate-btn');
  });

  it('renders NoteAnnotationApprovalPreview inside ApprovalSheet for create_note_annotation', () => {
    const req: PermissionRequestEvent = {
      kind: 'permission_request',
      id: 'perm-1',
      toolName: 'create_note_annotation',
      input: {
        path: 'Systems/Consistent Hashing.md',
        quote: 'virtual nodes',
        kind: 'callout',
        _annotationPreview: {
          vaultId: 'vault-1',
          vaultName: 'Knowledge',
          path: 'Systems/Consistent Hashing.md',
          kind: 'callout',
          calloutStyle: 'definition',
          displayMode: 'inline',
          color: 'blue',
          matchAll: true,
          title: 'Virtual Nodes',
          body: 'Balances key distribution.',
          quote: 'virtual nodes',
          headingAnchor: 'ring-balance',
          headingLabel: 'Ring Balance',
        },
      },
      title: 'Run create_note_annotation',
      displayName: null,
      filePath: 'Systems/Consistent Hashing.md',
      reason: null,
      canAllowForSession: false,
      questions: null,
    };

    expect(annotationPreviewFromToolInput(req.toolName, req.input)?.quote).toBe('virtual nodes');
    const html = renderToStaticMarkup(
      <ApprovalSheet request={req} queued={0} onDecide={() => undefined} disabled={false} />,
    );
    expect(html).toContain('data-testid="note-annotation-approval-preview"');
    expect(html).toContain('Definition Callout');
    expect(html).toContain('Inline');
    expect(html).toContain('Match all');
    expect(html).toContain('virtual nodes');
    expect(html).toContain('Balances key distribution.');
  });
});
