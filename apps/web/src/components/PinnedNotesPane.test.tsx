import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PinnedNotesPane } from './PinnedNotesPane.js';
import { Transcript } from './Transcript.js';
import { emptyTranscript, type TranscriptState } from '../agent/transcript.js';

// `renderMarkdown` delegates sanitization to DOMPurify, which requires a real
// DOM not loaded in `environment: 'node'`.
vi.mock('../agent/markdown.js', () => ({
  renderMarkdown: (text: string) => text,
}));

describe('PinnedNotesPane', () => {
  const sampleNote = {
    messageKey: 'a1',
    title: 'Ads CTR Prediction',
    markdown: '## Ads CTR Prediction\n- Features: user/ad cross features\n- Loss: calibrated log-loss',
    collapsed: false,
    heightPx: 260,
    updatedAt: 1000,
  };

  it('renders expanded markdown notes and resize handle', () => {
    const html = renderToStaticMarkup(
      <PinnedNotesPane
        note={sampleNote}
        onToggleCollapse={() => {}}
        onResize={() => {}}
        onUnpin={() => {}}
      />,
    );

    expect(html).toContain('data-testid="pinned-notes-pane"');
    expect(html).toContain('Ads CTR Prediction');
    expect(html).toContain('data-testid="pinned-notes-body"');
    expect(html).toContain('height:260px');
    expect(html).toContain('calibrated log-loss');
    expect(html).toContain('aria-label="Resize pinned notes"');
    expect(html).toContain('aria-label="Unpin notes"');
  });

  it('hides body and resize handle when collapsed', () => {
    const html = renderToStaticMarkup(
      <PinnedNotesPane
        note={{ ...sampleNote, collapsed: true }}
        onToggleCollapse={() => {}}
        onResize={() => {}}
        onUnpin={() => {}}
      />,
    );

    expect(html).toContain('pinned-notes-pane collapsed');
    expect(html).toContain('Ads CTR Prediction');
    expect(html).not.toContain('data-testid="pinned-notes-body"');
    expect(html).not.toContain('aria-label="Resize pinned notes"');
  });
});

describe('Transcript pin notes action', () => {
  it('renders Pin notes and active Pinned states on completed assistant messages when onPinNotes is provided', () => {
    const state: TranscriptState = {
      ...emptyTranscript(),
      items: [
        { type: 'text', key: 'u1', role: 'user', text: 'Design a feed ranker', streaming: false },
        { type: 'text', key: 'a1', role: 'assistant', text: '## Notes\nTwo-tower + GBDT.', streaming: false },
        { type: 'text', key: 'u2', role: 'user', text: 'Follow-up on cold start', streaming: false },
        { type: 'text', key: 'a2', role: 'assistant', text: 'Use content embeddings.', streaming: false },
      ],
    };

    const html = renderToStaticMarkup(
      <Transcript state={state} pinnedNoteKey="a1" onPinNotes={() => {}} />,
    );

    expect(html).toContain('pin-notes-btn pinned');
    expect(html).toContain('>Pinned<');
    expect(html).toContain('>Pin notes<');
  });

  it('omits the Pin notes button when onPinNotes is not passed', () => {
    const state: TranscriptState = {
      ...emptyTranscript(),
      items: [
        { type: 'text', key: 'u1', role: 'user', text: 'Hi', streaming: false },
        { type: 'text', key: 'a1', role: 'assistant', text: 'Hello!', streaming: false },
      ],
    };

    const html = renderToStaticMarkup(<Transcript state={state} />);
    expect(html).not.toContain('pin-notes-btn');
  });
});
