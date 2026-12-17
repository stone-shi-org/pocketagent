import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CoderPadStatusSummary,
  DetectedBrowserQuestion,
} from '@pocketagent/protocol';
import { buildDetectedQuestionAnswerPrompt } from '../hooks/useBrowserContext.js';
import { DetectedQuestionChips } from './DetectedQuestionChips.js';
import { CoderPadContextChip } from './FileChips.js';

const SAMPLE_CODERPAD: CoderPadStatusSummary = {
  connected: true,
  padKey: 'pad-1',
  padUrl: 'https://app.coderpad.io/PAD1',
  activeFile: 'src/lru_cache.py',
  filesCount: 3,
  projectFilesCount: 5,
  unopenedFilesCount: 2,
  hasProgramOutput: true,
  hasTerminalOutput: false,
  updatedAt: Date.now(),
  totalSyncs: 4,
};

function makeQuestion(id: string, text: string, speaker: 'other' | 'user' = 'other'): DetectedBrowserQuestion {
  return {
    id,
    text,
    source: speaker === 'user' ? 'mic' : 'tab-audio',
    speaker,
    tabId: 7,
    tabLabel: 'Interview Call',
    createdAt: Date.now(),
  };
}

describe('Browser Context web components & prompt builder', () => {
  it('formats detected question prompts using open note + CoderPad hints when available', () => {
    const q = makeQuestion('q1', '  Why is my   eviction   order wrong?  ');

    const withBoth = buildDetectedQuestionAnswerPrompt(q, {
      hasOpenNote: true,
      coderpad: SAMPLE_CODERPAD,
    });
    expect(withBoth).toContain('the currently open note');
    expect(withBoth).toContain('get_coderpad_snapshot');
    expect(withBoth).toContain('src/lru_cache.py');
    expect(withBoth).toContain('Question: Why is my eviction order wrong?');

    const noteOnly = buildDetectedQuestionAnswerPrompt(q, {
      hasOpenNote: true,
      coderpad: null,
    });
    expect(noteOnly).toContain('the currently open note');
    expect(noteOnly).not.toContain('live CoderPad code');

    const neither = buildDetectedQuestionAnswerPrompt(q);
    expect(neither).toContain('get_live_audio_transcript');
    expect(neither).toContain('get_coderpad_snapshot');
  });

  it('renders floating and inline DetectedQuestionChips newest-first with overflow badge and CoderPad tag', () => {
    const questions = [
      makeQuestion('q1', 'First question?'),
      makeQuestion('q2', 'Second question?'),
      makeQuestion('q3', 'Third question?', 'user'),
      makeQuestion('q4', 'Fourth newest question?'),
    ];

    const floatingHtml = renderToStaticMarkup(
      <DetectedQuestionChips
        questions={questions}
        coderpad={SAMPLE_CODERPAD}
        hasOpenNote
        variant="floating"
        onAnswer={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(floatingHtml).toContain('data-testid="detected-question-chips-floating"');
    expect(floatingHtml).toContain('Fourth newest question?');
    expect(floatingHtml).toContain('Third question?');
    expect(floatingHtml).toContain('Second question?');
    expect(floatingHtml).not.toContain('First question?');
    expect(floatingHtml).toContain('+1 more');
    expect(floatingHtml).toContain('CoderPad');
    expect(floatingHtml).toContain('You');
    expect(floatingHtml).toContain('Speaker');
    // Newest appears before older
    expect(floatingHtml.indexOf('Fourth newest question?')).toBeLessThan(
      floatingHtml.indexOf('Second question?'),
    );

    const emptyHtml = renderToStaticMarkup(
      <DetectedQuestionChips
        questions={[]}
        variant="inline"
        onAnswer={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(emptyHtml).toBe('');
  });

  it('renders CoderPadContextChip only when connected with active file & output details', () => {
    const connectedHtml = renderToStaticMarkup(
      <CoderPadContextChip coderpad={SAMPLE_CODERPAD} />,
    );
    expect(connectedHtml).toContain('data-testid="coderpad-context-chip"');
    expect(connectedHtml).toContain('CoderPad: lru_cache.py');
    expect(connectedHtml).toContain('3 files · output');

    const disconnectedHtml = renderToStaticMarkup(
      <CoderPadContextChip coderpad={{ ...SAMPLE_CODERPAD, connected: false }} />,
    );
    expect(disconnectedHtml).toBe('');
  });
});
