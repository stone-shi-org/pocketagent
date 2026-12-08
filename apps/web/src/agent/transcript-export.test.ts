import { describe, expect, it } from 'vitest';
import { buildExportFilename, formatTranscriptMarkdown } from './transcript-export.js';
import type { TranscriptItem } from './transcript.js';

describe('PA-233 transcript export helpers', () => {
  it('formats history and live transcript items into clean Markdown', () => {
    const history: TranscriptItem[] = [
      { type: 'text', key: 'h1', role: 'user', text: 'Summarize README', streaming: false },
      { type: 'text', key: 'h2', role: 'assistant', text: 'Here is the summary.', streaming: false },
    ];
    const items: TranscriptItem[] = [
      {
        type: 'tool',
        key: 't1',
        toolUseId: 'tu_1',
        name: 'Read',
        summary: 'Read README.md',
        filePath: 'README.md',
        input: { file_path: 'README.md' },
        result: '# PocketAgent',
        resultTruncated: false,
        isError: false,
        awaitingApproval: false,
        denied: false,
      },
      { type: 'command_output', key: 'c1', text: 'Status ok' },
      { type: 'notice', key: 'n1', level: 'info', text: 'Switched mode' },
    ];

    const md = formatTranscriptMarkdown({
      title: 'Docs Review',
      agentDisplayName: 'Claude Code',
      workspaceLabel: 'src/app',
      sessionId: 'sess_1',
      agentSessionId: 'conv_1',
      history,
      items,
    });

    expect(md).toContain('# Docs Review');
    expect(md).toContain('- **Agent:** Claude Code');
    expect(md).toContain('- **Conversation ID:** `conv_1`');
    expect(md).toContain('## User\n\nSummarize README');
    expect(md).toContain('## Assistant\n\nHere is the summary.');
    expect(md).toContain('### Tool: `Read` — Read README.md (ok)');
    expect(md).toContain('### Command Output\n\nStatus ok');
    expect(md).toContain('> **INFO**: Switched mode');
  });

  it('builds safe filenames from optional user argument or session title', () => {
    const fixedDate = new Date('2026-12-07T12:00:00Z');
    expect(buildExportFilename('', 'Claude Code · My Project', fixedDate)).toBe(
      'claude-code-my-project-2026-12-07.md',
    );
    expect(buildExportFilename('notes', 'Ignored', fixedDate)).toBe('notes.md');
    expect(buildExportFilename('../dir/chat-log.txt', 'Ignored', fixedDate)).toBe('chat-log.txt');
    expect(buildExportFilename('..', 'Fallback Title', fixedDate)).toBe(
      'fallback-title-2026-12-07.md',
    );
  });
});
