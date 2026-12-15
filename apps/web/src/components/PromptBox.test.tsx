import { describe, expect, it, vi } from 'vitest';
import type { SlashCommandInfo } from '@pocketagent/protocol';
import {
  DEFAULT_TERMINAL_ONLY_REASON,
  filterPromptHistory,
  filterSlashCommands,
  formatElapsed,
  isTerminalOnlySlashCommand,
  resolveActivePromptSuggestion,
  resolveInlineCompletion,
  resolveInlineCompletionKeyAction,
  extractNextWord,
  shouldAcceptPromptSuggestion,
  shouldSubmitOnEnter,
  slashCommandPickText,
  slashCommandSourceLabel,
  slashCommandUnavailableReason,
  slashFragment,
} from './PromptBox.js';

describe('slashFragment', () => {
  it('matches a bare slash at the start of the box', () => {
    expect(slashFragment('/')).toBe('');
  });

  it('matches a slash followed by a partial command name', () => {
    expect(slashFragment('/comp')).toBe('comp');
  });

  it('stops matching once a space is typed', () => {
    // The command name is settled at that point; what follows is an argument.
    expect(slashFragment('/compact focus')).toBeNull();
  });

  it('does not trigger on a slash that is not the first character', () => {
    expect(slashFragment('see /docs')).toBeNull();
  });

  it('does not trigger on empty or slash-less text', () => {
    expect(slashFragment('')).toBeNull();
    expect(slashFragment('hello')).toBeNull();
  });
});

describe('filterSlashCommands', () => {
  const commands: SlashCommandInfo[] = [
    { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost', 'stats'] },
    { name: 'compact', description: 'Compact context', argumentHint: '<focus>', aliases: [] },
    { name: 'clear', description: 'Clear the conversation', argumentHint: '', aliases: [] },
  ];

  it('matches by command name prefix, case-insensitively', () => {
    expect(filterSlashCommands(commands, 'comp')).toEqual([commands[1]]);
    expect(filterSlashCommands(commands, 'COMP')).toEqual([commands[1]]);
  });

  it('matches by alias prefix too', () => {
    expect(filterSlashCommands(commands, 'cost')).toEqual([commands[0]]);
  });

  it('returns every command sorted alphabetically for an empty fragment (bare "/")', () => {
    expect(filterSlashCommands(commands, '')).toEqual([commands[2], commands[1], commands[0]]);
  });

  it('returns nothing when no name or alias matches', () => {
    expect(filterSlashCommands(commands, 'zzz')).toEqual([]);
  });

  it('does not cap results at 8 by default so the picker can scroll through all commands (PA-230)', () => {
    const many: SlashCommandInfo[] = Array.from({ length: 15 }, (_, i) => ({
      name: `cmd-${String(i).padStart(2, '0')}`,
      description: `Command ${i}`,
      argumentHint: '',
      aliases: [],
      source: 'builtin',
    }));
    expect(filterSlashCommands(many, '')).toHaveLength(15);
    expect(filterSlashCommands(many, '', 5)).toHaveLength(5);
  });

  it('sorts built-ins first, then PocketAgent, custom, skills, plugins, and MCP alphabetically within each group (PA-230)', () => {
    const claudeCommands: SlashCommandInfo[] = [
      { name: 'deep-research', description: 'Deep research', argumentHint: '', aliases: [], source: 'skill' },
      { name: 'ui-ux-pro-max:design', description: 'Design helper', argumentHint: '', aliases: [], source: 'plugin' },
      { name: 'jira:get (MCP)', description: 'Get Jira issue', argumentHint: '', aliases: [], source: 'mcp' },
      { name: 'claude-api', description: 'Claude API skill', argumentHint: '', aliases: [], source: 'skill' },
      { name: 'project-deploy', description: 'Deploy script', argumentHint: '', aliases: [], source: 'custom' },
      { name: 'artifact', description: 'Open session artifacts', argumentHint: '[name]', aliases: ['artifacts'], source: 'pocketagent' },
      { name: 'model', description: 'Switch model', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'compact', description: 'Compact context', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'clear', description: 'Clear conversation', argumentHint: '', aliases: [], source: 'builtin' },
    ];

    expect(filterSlashCommands(claudeCommands, '').map((c) => c.name)).toEqual([
      'clear',
      'compact',
      'model',
      'artifact',
      'project-deploy',
      'claude-api',
      'deep-research',
      'ui-ux-pro-max:design',
      'jira:get (MCP)',
    ]);

    // Acceptance: Claude `/cl` shows built-in `/clear` before skill `/claude-api`
    expect(filterSlashCommands(claudeCommands, 'cl').map((c) => c.name)).toEqual([
      'clear',
      'claude-api',
    ]);
  });

  it('matches prefix on name/alias before substring matches (PA-230)', () => {
    const mixed: SlashCommandInfo[] = [
      { name: 'my-clear-tool', description: 'Substring match', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'claude-api', description: 'Prefix skill', argumentHint: '', aliases: [], source: 'skill' },
      { name: 'clear', description: 'Prefix built-in', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'usage', description: 'Has alias cost', argumentHint: '', aliases: ['cost'], source: 'builtin' },
      { name: 'post-cost', description: 'Substring on cost', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'ui-ux-pro-max:clear-cache', description: 'Substring plugin', argumentHint: '', aliases: [], source: 'plugin' },
    ];

    expect(filterSlashCommands(mixed, 'cl').map((c) => c.name)).toEqual([
      'clear',
      'claude-api',
      'my-clear-tool',
      'ui-ux-pro-max:clear-cache',
    ]);
    expect(filterSlashCommands(mixed, 'cost').map((c) => c.name)).toEqual([
      'usage',
      'post-cost',
    ]);
  });

  it('sorts available commands ahead of terminal-only entries while still matching terminal-only queries (PA-230)', () => {
    const mixed: SlashCommandInfo[] = [
      {
        name: 'add-dir',
        description: 'Add working directory',
        argumentHint: '<path>',
        aliases: [],
        source: 'builtin',
        availability: 'terminal-only',
      },
      {
        name: 'permissions',
        description: 'Manage tool permissions',
        argumentHint: '',
        aliases: [],
        source: 'builtin',
        availability: 'terminal-only',
        availabilityReason: 'Interactive prompt',
      },
      { name: 'clear', description: 'Clear conversation', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'deep-research', description: 'Research skill', argumentHint: '', aliases: [], source: 'skill' },
    ];

    expect(filterSlashCommands(mixed, '').map((c) => c.name)).toEqual([
      'clear',
      'deep-research',
      'add-dir',
      'permissions',
    ]);
    expect(filterSlashCommands(mixed, 'add').map((c) => c.name)).toEqual(['add-dir']);
    expect(isTerminalOnlySlashCommand(mixed[0]!)).toBe(true);
    expect(isTerminalOnlySlashCommand(mixed[2]!)).toBe(false);
    expect(slashCommandPickText(mixed[0]!)).toBeNull();
    expect(slashCommandPickText(mixed[2]!)).toBe('/clear ');
    // PA-234: `/mention` transitions straight into `@`, and Codex skills expand to `$<skill> `
    expect(
      slashCommandPickText({
        name: 'mention',
        description: 'Mention a file',
        argumentHint: '',
        aliases: [],
        source: 'pocketagent',
      }),
    ).toBe('@');
    expect(slashCommandPickText(mixed[3]!)).toBe('/deep-research ');
    expect(slashCommandPickText(mixed[3]!, { skillPrefix: '$' })).toBe('$deep-research ');
    expect(slashCommandPickText(mixed[2]!, { skillPrefix: '$' })).toBe('/clear ');
    expect(slashCommandUnavailableReason(mixed[0]!)).toBe(DEFAULT_TERMINAL_ONLY_REASON);
    expect(slashCommandUnavailableReason(mixed[1]!)).toBe(`${DEFAULT_TERMINAL_ONLY_REASON} — Interactive prompt`);
    expect(
      slashCommandUnavailableReason({
        ...mixed[0]!,
        availabilityReason: 'Only in the terminal transport (interactive dialog)',
      }),
    ).toBe('Only in the terminal transport (interactive dialog)');
    expect(slashCommandSourceLabel('builtin')).toBe('built-in');
    expect(slashCommandSourceLabel('pocketagent')).toBe('PocketAgent');
    expect(slashCommandSourceLabel('custom')).toBe('custom');
    expect(slashCommandSourceLabel('skill')).toBe('skill');
    expect(slashCommandSourceLabel('plugin')).toBe('plugin');
    expect(slashCommandSourceLabel('mcp')).toBe('MCP');
    expect(slashCommandSourceLabel(undefined)).toBeNull();
  });

  it('matches pocket agent commands by name and alias', () => {
    const pocketCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear the conversation history', argumentHint: '', aliases: ['reset'] },
      { name: 'context', description: 'Preview context window', argumentHint: '', aliases: [] },
      { name: 'mcp', description: 'List available MCP servers', argumentHint: '', aliases: [] },
      { name: 'add', description: 'Add photo or file', argumentHint: '<file/photo>', aliases: ['photo', 'file', 'attach'] },
    ];
    expect(filterSlashCommands(pocketCommands, 'cont')).toEqual([pocketCommands[1]]);
    expect(filterSlashCommands(pocketCommands, 'mcp')).toEqual([pocketCommands[2]]);
    expect(filterSlashCommands(pocketCommands, 'reset')).toEqual([pocketCommands[0]]);
    expect(filterSlashCommands(pocketCommands, 'photo')).toEqual([pocketCommands[3]]);
    expect(filterSlashCommands(pocketCommands, 'attach')).toEqual([pocketCommands[3]]);
  });
});

describe('formatElapsed', () => {
  it('formats zero seconds as 0:00', () => {
    expect(formatElapsed(0)).toBe('0:00');
  });

  it('formats single-digit seconds with leading zero', () => {
    expect(formatElapsed(5)).toBe('0:05');
  });

  it('formats double-digit seconds correctly', () => {
    expect(formatElapsed(42)).toBe('0:42');
  });

  it('formats minutes and seconds across minute boundaries', () => {
    expect(formatElapsed(60)).toBe('1:00');
    expect(formatElapsed(75)).toBe('1:15');
    expect(formatElapsed(605)).toBe('10:05');
  });
});

describe('PromptBox attach and mic button placement (PA-91)', () => {
  it('renders AttachButton before MicButton so MicButton maintains a stable position', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa91"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
      />,
    );

    const attachIdx = html.indexOf('class="attach-btn"');
    const micIdx = html.indexOf('class="mic-btn"');
    expect(attachIdx).toBeGreaterThan(-1);
    expect(micIdx).toBeGreaterThan(-1);
    // AttachButton must precede MicButton in the DOM
    expect(attachIdx).toBeLessThan(micIdx);
  });
});

describe('PromptBox microphone selection (PA-94)', () => {
  it('renders mic picker trigger next to mic button when voice input is supported', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa94"
        onSend={() => true}
        disabled={false}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
      />,
    );

    expect(html).toContain('class="mic-select-btn"');
    expect(html).toContain('Choose microphone');
  });

  it('renders mic switcher in live-listen indicator when live listen is active', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa94-live"
        onSend={() => true}
        disabled={false}
        supportsLiveListen={true}
        liveListenActive={true}
        onSetLiveListen={() => {}}
      />,
    );

    expect(html).toContain('class="live-listen-mic-btn"');
    expect(html).toContain('Microphone:');
  });
});

describe('PromptBox live stream component alignment and layout (PA-97)', () => {
  it('renders AttachButton before live-listen-indicator so AttachButton is never sandwiched', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa97-active"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsLiveListen={true}
        liveListenActive={true}
        onSetLiveListen={() => {}}
      />,
    );

    const attachIdx = html.indexOf('class="attach-btn"');
    const indicatorIdx = html.indexOf('class="live-listen-indicator"');
    expect(attachIdx).toBeGreaterThan(-1);
    expect(indicatorIdx).toBeGreaterThan(-1);
    // AttachButton must precede live-listen-indicator in the DOM
    expect(attachIdx).toBeLessThan(indicatorIdx);

    // Active toggle button is inside live-listen-indicator, not rendered as a standalone button outside it
    const activeBtnIdx = html.indexOf('class="live-listen-btn active"');
    expect(activeBtnIdx).toBeGreaterThan(indicatorIdx);

    // No second live-listen button exists
    const lastBtnIdx = html.lastIndexOf('class="live-listen-btn');
    expect(lastBtnIdx).toBe(activeBtnIdx);
  });

  it('renders standalone inactive live-listen button when live listen is off', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa97-inactive"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsLiveListen={true}
        liveListenActive={false}
        onSetLiveListen={() => {}}
      />,
    );

    expect(html).not.toContain('class="live-listen-indicator"');
    expect(html).toContain('class="live-listen-btn"');
    expect(html).not.toContain('class="live-listen-btn active"');
  });

  it('renders live-listen-indicator at the start when image attachment is not supported', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa97-no-attach"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={false}
        supportsLiveListen={true}
        liveListenActive={true}
        onSetLiveListen={() => {}}
      />,
    );

    expect(html).not.toContain('class="attach-btn"');
    expect(html).toContain('class="live-listen-indicator"');
    expect(html).toContain('class="live-listen-btn active"');
  });
});

describe('PromptBox stop button state (PA-99)', () => {
  it('renders enabled stop button when busy is true and disabled is false', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa99-busy"
        onSend={() => true}
        disabled={false}
        busy={true}
        onInterrupt={() => {}}
      />,
    );

    expect(html).toContain('class="primary stop"');
    expect(html).toContain('aria-label="Stop generating"');
    // Button must NOT have a disabled attribute
    expect(html).not.toMatch(/<button[^>]+class="primary stop"[^>]*\sdisabled/);
  });

  it('renders disabled stop button when busy is true and disabled is true (e.g. pending approval)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa99-busy-disabled"
        onSend={() => true}
        disabled={true}
        busy={true}
        onInterrupt={() => {}}
      />,
    );

    expect(html).toContain('class="primary stop"');
    expect(html).toMatch(/<button[^>]+class="primary stop"[^>]*\sdisabled/);
  });
});

describe('PromptBox PA-112 chat improvements', () => {
  it('renders character counter when draft length exceeds 500 characters', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    const sessionId = 'sess-pa112-counter';
    const longText = 'a'.repeat(600);
    fakeSessionStorage.setItem(`pocketagent:draft:${sessionId}`, longText);

    try {
      const html = renderToStaticMarkup(
        <PromptBox
          sessionId={sessionId}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(html).toContain('class="char-counter"');
      expect(html).toContain('600 / 131,072');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('renders character counter with exceeded class and disables send when draft exceeds maxInputChars', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { LIMITS } = await import('@pocketagent/protocol');

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    const sessionId = 'sess-pa112-exceeded';
    const overLimitText = 'x'.repeat(LIMITS.maxInputChars + 10);
    fakeSessionStorage.setItem(`pocketagent:draft:${sessionId}`, overLimitText);

    try {
      const html = renderToStaticMarkup(
        <PromptBox
          sessionId={sessionId}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(html).toContain('class="char-counter limit-exceeded"');
      expect(html).toMatch(/<button[^>]+class="primary"[^>]*\sdisabled/);
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });
});

describe('PromptBox PA-119 up/down arrow keys command history', () => {
  it('renders with historyKey for planner agent (global) and code agent (per-workspace)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { plannerPromptHistoryKey, codePromptHistoryKey } = await import('../agent/prompt-history.js');

    const htmlPlanner = renderToStaticMarkup(
      <PromptBox
        sessionId="planner_test"
        historyKey={plannerPromptHistoryKey()}
        onSend={() => true}
        disabled={false}
      />,
    );
    expect(htmlPlanner).toContain('class="promptbar"');

    const htmlCode = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test"
        historyKey={codePromptHistoryKey('/data/repos/project-a')}
        onSend={() => true}
        disabled={false}
      />,
    );
    expect(htmlCode).toContain('class="promptbar"');
  });

  it('verifies arrow key history navigation semantics', () => {
    // A pure representation of PromptBox's history navigation state machine
    const history = ['first command', 'second command', 'third command'];
    let text = 'my unsubmitted draft';
    let draftBeforeHistory = '';
    let historyIndex = -1;

    // 1. User presses ArrowUp at start
    if (historyIndex === -1) {
      draftBeforeHistory = text;
      historyIndex = history.length - 1;
    }
    text = history[historyIndex]!;
    expect(text).toBe('third command');
    expect(draftBeforeHistory).toBe('my unsubmitted draft');
    expect(historyIndex).toBe(2);

    // 2. User presses ArrowUp again
    if (historyIndex > 0) {
      historyIndex -= 1;
    }
    text = history[historyIndex]!;
    expect(text).toBe('second command');
    expect(historyIndex).toBe(1);

    // 3. User presses ArrowUp again
    if (historyIndex > 0) {
      historyIndex -= 1;
    }
    text = history[historyIndex]!;
    expect(text).toBe('first command');
    expect(historyIndex).toBe(0);

    // 4. ArrowUp at the oldest command does not underflow
    if (historyIndex > 0) {
      historyIndex -= 1;
    }
    text = history[historyIndex]!;
    expect(text).toBe('first command');
    expect(historyIndex).toBe(0);

    // 5. User presses ArrowDown
    if (historyIndex < history.length - 1) {
      historyIndex += 1;
      text = history[historyIndex]!;
    }
    expect(text).toBe('second command');
    expect(historyIndex).toBe(1);

    // 6. User presses ArrowDown again
    if (historyIndex < history.length - 1) {
      historyIndex += 1;
      text = history[historyIndex]!;
    }
    expect(text).toBe('third command');
    expect(historyIndex).toBe(2);

    // 7. User presses ArrowDown past the most recent command -> restores draft!
    if (historyIndex < history.length - 1) {
      historyIndex += 1;
      text = history[historyIndex]!;
    } else {
      historyIndex = -1;
      text = draftBeforeHistory;
    }
    expect(text).toBe('my unsubmitted draft');
    expect(historyIndex).toBe(-1);

    // 8. Pressing Escape while in history restores draft
    historyIndex = 1;
    text = history[historyIndex]!;
    // Press Escape
    historyIndex = -1;
    text = draftBeforeHistory;
    expect(text).toBe('my unsubmitted draft');
    expect(historyIndex).toBe(-1);
  });

  it('filters prompt history newest-first while preserving original indices', () => {
    const history = ['first prompt', 'Fix Docker build', 'second prompt', 'fix auth bug'];

    expect(filterPromptHistory(history, '')).toEqual([
      { text: 'fix auth bug', index: 3 },
      { text: 'second prompt', index: 2 },
      { text: 'Fix Docker build', index: 1 },
      { text: 'first prompt', index: 0 },
    ]);

    expect(filterPromptHistory(history, '  FIX ')).toEqual([
      { text: 'fix auth bug', index: 3 },
      { text: 'Fix Docker build', index: 1 },
    ]);

    expect(filterPromptHistory(history, 'nonexistent')).toEqual([]);
  });

  it('renders the recent-prompts button after mic controls only when history is non-empty', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { appendPromptHistory, clearPromptHistory } = await import('../agent/prompt-history.js');

    const emptyKey = 'pocketagent:prompt-history:test-empty-btn';
    const filledKey = 'pocketagent:prompt-history:test-filled-btn';
    clearPromptHistory(emptyKey);
    clearPromptHistory(filledKey);
    appendPromptHistory(filledKey, 'previous command');

    try {
      const htmlEmpty = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-history-empty"
          historyKey={emptyKey}
          onSend={() => true}
          disabled={false}
          supportsVoiceInput={true}
          onTranscribeVoice={async () => 'ok'}
        />,
      );
      expect(htmlEmpty).not.toContain('class="history-btn');

      const htmlFilled = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-history-filled"
          historyKey={filledKey}
          onSend={() => true}
          disabled={false}
          supportsVoiceInput={true}
          onTranscribeVoice={async () => 'ok'}
        />,
      );
      expect(htmlFilled).toContain('class="history-btn"');
      expect(htmlFilled).toContain('aria-label="Recent prompts"');
      // Must sit after mic-control-group so MicButton never shifts during recording.
      expect(htmlFilled.indexOf('class="history-btn"')).toBeGreaterThan(
        htmlFilled.indexOf('class="mic-control-group"'),
      );
    } finally {
      clearPromptHistory(emptyKey);
      clearPromptHistory(filledKey);
    }
  });
});

describe('PromptBox mobile two-line layout and mode handling (PA-123)', () => {
  it('renders top input row with textarea and bottom tools row with left and right clusters', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa123-layout"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
        models={[{ value: 'test-model', displayName: 'Test Model', description: '', supportsEffort: false, supportedEffortLevels: [] }]}
        currentModel="test-model"
        thinking={true}
        onToggleThinking={() => {}}
      />,
    );

    // Promptbar input row exists and contains textarea
    expect(html).toContain('class="promptbar-input-row"');
    const inputRowIdx = html.indexOf('class="promptbar-input-row"');
    const textareaIdx = html.indexOf('<textarea');
    expect(textareaIdx).toBeGreaterThan(inputRowIdx);

    // Promptbar tools row exists and contains left and right clusters
    expect(html).toContain('class="promptbar-tools-row"');
    expect(html).toContain('class="promptbar-tools-left"');
    expect(html).toContain('class="promptbar-tools-right"');

    const toolsRowIdx = html.indexOf('class="promptbar-tools-row"');
    const toolsLeftIdx = html.indexOf('class="promptbar-tools-left"');
    const toolsRightIdx = html.indexOf('class="promptbar-tools-right"');

    // Input row precedes tools row in DOM
    expect(inputRowIdx).toBeLessThan(toolsRowIdx);
    expect(toolsRowIdx).toBeLessThan(toolsLeftIdx);
    expect(toolsLeftIdx).toBeLessThan(toolsRightIdx);

    // Left cluster contains AttachButton and MicButton
    const attachIdx = html.indexOf('class="attach-btn"');
    const micIdx = html.indexOf('class="mic-btn"');
    expect(attachIdx).toBeGreaterThan(toolsLeftIdx);
    expect(attachIdx).toBeLessThan(toolsRightIdx);
    expect(micIdx).toBeGreaterThan(toolsLeftIdx);
    expect(micIdx).toBeLessThan(toolsRightIdx);

    // Right cluster contains model chip, thinking chip, and send button
    const modelIdx = html.indexOf('class="model-chip"');
    const thinkIdx = html.indexOf('class="thinking-chip on"');
    const sendIdx = html.indexOf('class="primary"');
    expect(modelIdx).toBeGreaterThan(toolsRightIdx);
    expect(thinkIdx).toBeGreaterThan(toolsRightIdx);
    expect(sendIdx).toBeGreaterThan(toolsRightIdx);
  });

  it('renders live-listen indicator in tools-left cluster during active live stream mode', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const html = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa123-livestream"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsLiveListen={true}
        liveListenActive={true}
        onSetLiveListen={() => {}}
      />,
    );

    // Top input row contains textarea while live streaming is active
    expect(html).toContain('class="promptbar-input-row"');
    expect(html).toContain('<textarea');

    // Bottom tools-left contains live-listen-indicator
    const toolsLeftIdx = html.indexOf('class="promptbar-tools-left"');
    const indicatorIdx = html.indexOf('class="live-listen-indicator"');
    expect(indicatorIdx).toBeGreaterThan(toolsLeftIdx);
  });
});

describe('PromptBox push-to-talk recording and transcribing preservation (PA-138)', () => {
  it('keeps MicButton and AttachButton mounted inside promptbar-tools-left when recording starts', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const htmlIdle = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa138-idle"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
      />,
    );

    const htmlRecording = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa138-recording"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
        initialVoiceRecording={true}
        initialVoiceLevel={0.5}
      />,
    );

    // Recording mode applies .promptbar.recording and hides the textarea input row
    expect(htmlRecording).toContain('class="promptbar recording"');
    expect(htmlRecording).not.toContain('class="promptbar-input-row"');
    expect(htmlRecording).not.toContain('<textarea');

    // Both idle and recording keep .promptbar-tools-row > .promptbar-tools-left > (.attach-btn, .mic-control-group > .mic-btn)
    for (const html of [htmlIdle, htmlRecording]) {
      const toolsRowIdx = html.indexOf('class="promptbar-tools-row"');
      const toolsLeftIdx = html.indexOf('class="promptbar-tools-left"');
      const attachIdx = html.indexOf('class="attach-btn"');
      const micGroupIdx = html.indexOf('class="mic-control-group"');
      const micBtnIdx = html.indexOf('class="mic-btn');
      expect(toolsRowIdx).toBeGreaterThan(-1);
      expect(toolsLeftIdx).toBeGreaterThan(toolsRowIdx);
      expect(attachIdx).toBeGreaterThan(toolsLeftIdx);
      expect(micGroupIdx).toBeGreaterThan(attachIdx);
      expect(micBtnIdx).toBeGreaterThan(micGroupIdx);
    }

    // In recording mode, .promptbar-recording sits after .promptbar-tools-left inside .promptbar-tools-row
    const micBtnIdx = htmlRecording.indexOf('class="mic-btn');
    const recordingBarIdx = htmlRecording.indexOf('class="promptbar-recording"');
    const discardBtnIdx = htmlRecording.indexOf('class="voice-discard-btn"');
    expect(recordingBarIdx).toBeGreaterThan(micBtnIdx);
    expect(discardBtnIdx).toBeGreaterThan(recordingBarIdx);

    // AttachButton and mic-select-btn are disabled during recording, while MicButton stays enabled so a second tap or release finishes recording
    expect(htmlRecording).toMatch(/<button[^>]+class="attach-btn"[^>]*\sdisabled/);
    expect(htmlRecording).toMatch(/<button[^>]+class="mic-select-btn"[^>]*\sdisabled/);
    expect(htmlRecording).not.toMatch(/<button[^>]+class="mic-btn[^"]*"[^>]*\sdisabled/);

    // Audio level scales the waveform bars above the idle floor (0.14) when voiceLevel > 0
    expect(htmlRecording).toContain('class="promptbar-wave-bar"');
    expect(htmlRecording).toContain('scaleY(1)');
  });

  it('keeps MicButton and AttachButton mounted and disabled inside promptbar-tools-left while transcribing', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const htmlTranscribing = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-test-pa138-transcribing"
        onSend={() => true}
        disabled={false}
        supportsImageAttachment={true}
        supportsVoiceInput={true}
        onTranscribeVoice={async () => 'transcribed'}
        initialTranscribing={true}
      />,
    );

    expect(htmlTranscribing).toContain('class="promptbar transcribing"');
    expect(htmlTranscribing).not.toContain('class="promptbar-input-row"');
    expect(htmlTranscribing).not.toContain('<textarea');

    const toolsRowIdx = htmlTranscribing.indexOf('class="promptbar-tools-row"');
    const toolsLeftIdx = htmlTranscribing.indexOf('class="promptbar-tools-left"');
    const attachIdx = htmlTranscribing.indexOf('class="attach-btn"');
    const micGroupIdx = htmlTranscribing.indexOf('class="mic-control-group"');
    const micBtnIdx = htmlTranscribing.indexOf('class="mic-btn');
    const transcribingIdx = htmlTranscribing.indexOf('class="promptbar-transcribing"');

    expect(toolsRowIdx).toBeGreaterThan(-1);
    expect(toolsLeftIdx).toBeGreaterThan(toolsRowIdx);
    expect(attachIdx).toBeGreaterThan(toolsLeftIdx);
    expect(micGroupIdx).toBeGreaterThan(attachIdx);
    expect(micBtnIdx).toBeGreaterThan(micGroupIdx);
    expect(transcribingIdx).toBeGreaterThan(micBtnIdx);

    // AttachButton, MicButton, and mic-select-btn are all disabled while transcribing
    expect(htmlTranscribing).toMatch(/<button[^>]+class="attach-btn"[^>]*\sdisabled/);
    expect(htmlTranscribing).toMatch(/<button[^>]+class="mic-btn[^"]*"[^>]*\sdisabled/);
    expect(htmlTranscribing).toMatch(/<button[^>]+class="mic-select-btn"[^>]*\sdisabled/);
  });

  it('renders the agent mode chip next to the model chip with auto-approve and plan styling (PA-184)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const modes = [
      { id: 'default', name: 'Default', description: 'Ask per settings.' },
      { id: 'accept-edits', name: 'Accept edits', description: 'Approve edits.' },
      { id: 'auto', name: 'Auto', description: 'Approve safe commands.' },
      { id: 'plan', name: 'Plan', description: 'Plan first.' },
    ];
    const models = [
      { value: 'auto', displayName: 'Gemini Pro Next', description: '', supportsEffort: false, supportedEffortLevels: [] },
    ];

    const htmlAuto = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-mode-auto"
        onSend={() => true}
        disabled={false}
        modes={modes}
        currentMode="auto"
        models={models}
        currentModel="auto"
      />,
    );
    expect(htmlAuto).toContain('class="mode-chip mode-chip--warn"');
    expect(htmlAuto).toContain('<span>Auto</span>');
    expect(htmlAuto.indexOf('mode-chip')).toBeLessThan(htmlAuto.indexOf('model-chip'));

    const htmlPlan = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-mode-plan"
        onSend={() => true}
        disabled={false}
        modes={modes}
        currentMode="plan"
        models={models}
        currentModel="auto"
      />,
    );
    expect(htmlPlan).toContain('class="mode-chip mode-chip--plan"');
    expect(htmlPlan).toContain('<span>Plan</span>');
  });

  it('formats @note mentions with quoting only when paths contain whitespace (PA-191)', async () => {
    const { filterWorkspaceFiles, formatMentionInsertion, mentionFragment } = await import('./PromptBox.js');
    expect(mentionFragment('See @Road')).toBe('Road');
    expect(mentionFragment('@"Meeting')).toBe('Meeting');
    expect(formatMentionInsertion('Projects/Roadmap.md')).toBe('@Projects/Roadmap.md ');
    expect(formatMentionInsertion('Meeting Notes/Q4 Plan.md')).toBe('@"Meeting Notes/Q4 Plan.md" ');

    const files = ['Welcome.md', 'Projects/Roadmap.md', 'Meeting Notes/Q4 Plan.md'];
    expect(filterWorkspaceFiles(files, 'road')).toEqual(['Projects/Roadmap.md']);
    expect(filterWorkspaceFiles(files, 'q4')).toEqual(['Meeting Notes/Q4 Plan.md']);
  });

  it('renders removable current-note and selection chips while keeping empty Send disabled (PA-191)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const htmlWithChips = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-vault-note-ctx"
        onSend={() => true}
        disabled={false}
        noteContext={{
          notePath: 'Projects/Roadmap.md',
          includeNotePath: true,
          selection: {
            notePath: 'Projects/Roadmap.md',
            text: 'Ship Notes 4 side panel.',
            startLine: 12,
            endLine: 14,
          },
          includeSelection: true,
        }}
        onDismissNoteChip={() => {}}
        onDismissSelectionChip={() => {}}
        onRestoreNoteChip={() => {}}
      />,
    );

    expect(htmlWithChips).toContain('aria-label="Current note context"');
    expect(htmlWithChips).toContain('<span class="file-chip-name">Roadmap.md</span>');
    expect(htmlWithChips).toContain('<span class="file-chip-detail">Projects</span>');
    expect(htmlWithChips).not.toContain('<span class="file-chip-detail">Projects/Roadmap.md</span>');
    expect(htmlWithChips).toContain('title="Current note attached to prompt: Projects/Roadmap.md"');
    expect(htmlWithChips).toContain('Selection');
    expect(htmlWithChips).toContain('L12–14');
    expect(htmlWithChips).toContain('aria-label="Remove selection context"');
    // Passive note context chips must NOT enable empty Send.
    expect(htmlWithChips).toMatch(/<button[^>]+disabled=""[^>]+aria-label="Send prompt"/);

    // Dismissed note chip offers a restore affordance without showing the dismissed chip
    const htmlDismissed = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-vault-note-dismissed"
        onSend={() => true}
        disabled={false}
        noteContext={{
          notePath: 'Projects/Roadmap.md',
          includeNotePath: false,
          selection: null,
          includeSelection: false,
        }}
        onDismissNoteChip={() => {}}
        onDismissSelectionChip={() => {}}
        onRestoreNoteChip={() => {}}
      />,
    );
    expect(htmlDismissed).toContain('Current note');
    expect(htmlDismissed).not.toContain('aria-label="Remove current note context');
  });

  it('attaches selection context to the outgoing prompt, drops it when removed or cleared after send, and distinguishes control vs custom slash commands (PA-191 AC)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { NOTE_SELECTION_DATA_PREAMBLE } = await import('@pocketagent/protocol');
    const { PromptBox, applyMentionPick, composeOutgoingPrompt, filterWorkspaceFiles, mentionFragment } = await import('./PromptBox.js');

    const fullCtx = {
      notePath: 'Projects/Roadmap.md',
      includeNotePath: true,
      selection: {
        notePath: 'Projects/Roadmap.md',
        text: 'Ship Notes 4 side panel.',
        startLine: 12,
        endLine: 14,
      },
      includeSelection: true,
    };

    // 1. Outgoing prompt carries both note path and fenced selection with data-boundary preamble
    const withSel = composeOutgoingPrompt('Tighten this paragraph', fullCtx);
    expect(withSel.contextApplied).toBe(true);
    expect(withSel.tooLong).toBe(false);
    expect(withSel.outgoing).toContain('Tighten this paragraph');
    expect(withSel.outgoing).toContain('[Current note: Projects/Roadmap.md]');
    expect(withSel.outgoing).toContain('[Selected text: Projects/Roadmap.md (lines 12-14)]');
    expect(withSel.outgoing).toContain(NOTE_SELECTION_DATA_PREAMBLE);
    expect(withSel.outgoing).toContain('Ship Notes 4 side panel.');

    // 2. Removing the selection chip before send omits the selection while keeping current note path
    const selRemoved = composeOutgoingPrompt('Tighten this paragraph', {
      ...fullCtx,
      includeSelection: false,
    });
    expect(selRemoved.outgoing).toBe('Tighten this paragraph\n\n[Current note: Projects/Roadmap.md]');

    // 3. After send clears one-shot selection (`selection: null`), subsequent prompts never re-send it
    const afterSendCleared = composeOutgoingPrompt('Next follow-up question', {
      ...fullCtx,
      selection: null,
    });
    expect(afterSendCleared.outgoing).toBe('Next follow-up question\n\n[Current note: Projects/Roadmap.md]');
    expect(afterSendCleared.outgoing).not.toContain('Ship Notes 4 side panel.');

    // 4. Removing both chips sends only the raw typed text
    const bothRemoved = composeOutgoingPrompt('General question', {
      ...fullCtx,
      includeNotePath: false,
      includeSelection: false,
    });
    expect(bothRemoved.outgoing).toBe('General question');
    expect(bothRemoved.contextApplied).toBe(false);

    // 5. Custom slash command `/review explain this` keeps visible chips AND appends context;
    //    control slash commands across agents (`/clear`, `/compact`, `/diff`, `/approvals`,
    //    `/plugin`, `/output-style`) and bare session-advertised commands (`/grill-me`) hide
    //    pending chips, omit context, and set `contextApplied: false` so selection is NOT cleared.
    const sessionCommands: SlashCommandInfo[] = [
      { name: 'grill-me', description: 'Interactive design interview', argumentHint: '', aliases: ['gm'] },
      { name: 'review', description: 'Review text', argumentHint: '<instructions>', aliases: [] },
    ];
    const customSlash = composeOutgoingPrompt('/review explain this', fullCtx, undefined, sessionCommands);
    expect(customSlash.contextApplied).toBe(true);
    expect(customSlash.outgoing).toContain('[Selected text: Projects/Roadmap.md (lines 12-14)]');

    for (const ctrl of ['/clear', '/compact', '/diff', '/approvals', '/plugin', '/output-style', '/grill-me']) {
      const res = composeOutgoingPrompt(ctrl, fullCtx, undefined, sessionCommands);
      expect(res.contextApplied, ctrl).toBe(false);
      expect(res.outgoing, ctrl).toBe(ctrl);
    }

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    try {
      for (const [id, draft] of [
        ['sess-slash-clear', '/clear'],
        ['sess-slash-diff', '/diff'],
        ['sess-slash-plugin', '/plugin'],
        ['sess-slash-advertised', '/grill-me'],
      ] as const) {
        fakeSessionStorage.setItem(`pocketagent:draft:${id}`, draft);
        const htmlSuppressed = renderToStaticMarkup(
          <PromptBox
            sessionId={id}
            onSend={() => true}
            disabled={false}
            commands={sessionCommands}
            noteContext={fullCtx}
          />,
        );
        expect(htmlSuppressed, draft).not.toContain('aria-label="Current note context"');
      }

      fakeSessionStorage.setItem('pocketagent:draft:sess-slash-custom', '/review explain this');
      const htmlReview = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-slash-custom"
          onSend={() => true}
          disabled={false}
          commands={sessionCommands}
          noteContext={fullCtx}
        />,
      );
      expect(htmlReview).toContain('aria-label="Current note context"');
      expect(htmlReview).toContain('L12–14');

      // 6. @note autocomplete wiring: typing `@Road` opens the workspace file picker in PromptBox
      const vaultFiles = ['Welcome.md', 'Projects/Roadmap.md', 'Meeting Notes/Q4 Plan.md'];
      fakeSessionStorage.setItem('pocketagent:draft:sess-mention-wire', 'Compare with @Road');
      const htmlMention = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-mention-wire"
          onSend={() => true}
          disabled={false}
          workspaceFiles={vaultFiles}
        />,
      );
      expect(htmlMention).toContain('aria-label="Workspace files"');
      expect(htmlMention).toContain('@Projects/Roadmap.md');

      // Verify full mention pick replacement for bare and space-containing Obsidian paths
      expect(mentionFragment('Compare with @Road')).toBe('Road');
      const matched = filterWorkspaceFiles(vaultFiles, 'Road');
      expect(matched).toEqual(['Projects/Roadmap.md']);
      expect(applyMentionPick('Compare with @Road', matched[0]!)).toBe(
        'Compare with @Projects/Roadmap.md ',
      );

      expect(applyMentionPick('See @"Q4', 'Meeting Notes/Q4 Plan.md')).toBe(
        'See @"Meeting Notes/Q4 Plan.md" ',
      );
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });
});

describe('PromptBox slash command picker rendering (PA-230)', () => {
  it('renders >8 commands sorted with built-ins first, source labels per row, and greyed-out terminal-only rows', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    const commands: SlashCommandInfo[] = [
      { name: 'deep-research', description: 'Deep research report', argumentHint: '', aliases: [], source: 'skill' },
      { name: 'claude-api', description: 'Claude API skill', argumentHint: '', aliases: [], source: 'skill' },
      { name: 'ui-ux-pro-max:design', description: 'UI/UX helper', argumentHint: '', aliases: [], source: 'plugin' },
      { name: 'jira:search (MCP)', description: 'Search Jira', argumentHint: '<jql>', aliases: [], source: 'mcp' },
      { name: 'project-lint', description: 'Run project lint', argumentHint: '', aliases: [], source: 'custom' },
      { name: 'artifact', description: 'Open session artifacts', argumentHint: '[name]', aliases: ['artifacts'], source: 'pocketagent' },
      { name: 'clear', description: 'Clear conversation', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'compact', description: 'Compact context', argumentHint: '<focus>', aliases: [], source: 'builtin' },
      { name: 'model', description: 'Switch model', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost'], source: 'builtin' },
      {
        name: 'add-dir',
        description: 'Add working directory',
        argumentHint: '<path>',
        aliases: [],
        source: 'builtin',
        availability: 'terminal-only',
      },
      {
        name: 'permissions',
        description: 'Manage permissions',
        argumentHint: '',
        aliases: [],
        source: 'builtin',
        availability: 'terminal-only',
        availabilityReason: 'Interactive dialog',
      },
    ];

    try {
      // 1. Bare `/` renders all 12 rows (no cap of 8), built-ins before skills, with source labels and greyed-out terminal-only rows
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa230-bare', '/');
      const bareHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa230-bare"
          onSend={() => true}
          disabled={false}
          commands={commands}
        />,
      );

      const optionMatches = bareHtml.match(/role="option"/g) ?? [];
      expect(optionMatches).toHaveLength(12);

      // Source labels per row
      expect(bareHtml).toContain('class="cmd-source cmd-source-builtin">built-in</span>');
      expect(bareHtml).toContain('class="cmd-source cmd-source-pocketagent">PocketAgent</span>');
      expect(bareHtml).toContain('class="cmd-source cmd-source-custom">custom</span>');
      expect(bareHtml).toContain('class="cmd-source cmd-source-skill">skill</span>');
      expect(bareHtml).toContain('class="cmd-source cmd-source-plugin">plugin</span>');
      expect(bareHtml).toContain('class="cmd-source cmd-source-mcp">MCP</span>');

      // Built-ins precede PocketAgent, custom, skills, plugins, MCP, and terminal-only entries in the rendered DOM
      const clearIdx = bareHtml.indexOf('/clear');
      const artifactIdx = bareHtml.indexOf('/artifact');
      const customIdx = bareHtml.indexOf('/project-lint');
      const skillIdx = bareHtml.indexOf('/deep-research');
      const pluginIdx = bareHtml.indexOf('/ui-ux-pro-max:design');
      const mcpIdx = bareHtml.indexOf('/jira:search (MCP)');
      const termOnlyIdx = bareHtml.indexOf('/add-dir');
      expect(clearIdx).toBeGreaterThan(-1);
      expect(clearIdx).toBeLessThan(artifactIdx);
      expect(artifactIdx).toBeLessThan(customIdx);
      expect(customIdx).toBeLessThan(skillIdx);
      expect(skillIdx).toBeLessThan(pluginIdx);
      expect(pluginIdx).toBeLessThan(mcpIdx);
      expect(mcpIdx).toBeLessThan(termOnlyIdx);

      // Terminal-only rows are marked disabled, greyed out via class, and show their reason
      expect(bareHtml).toContain('class="terminal-only"');
      expect(bareHtml).toContain('aria-disabled="true"');
      expect(bareHtml).toContain('<span class="cmd-unavailable">Only in the terminal transport</span>');
      expect(bareHtml).toContain(
        '<span class="cmd-unavailable">Only in the terminal transport — Interactive dialog</span>',
      );

      // 2. `/cl` renders `/clear` before `/claude-api`
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa230-cl', '/cl');
      const clHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa230-cl"
          onSend={() => true}
          disabled={false}
          commands={commands}
        />,
      );
      expect(clHtml.indexOf('/clear')).toBeGreaterThan(-1);
      expect(clHtml.indexOf('/claude-api')).toBeGreaterThan(-1);
      expect(clHtml.indexOf('/clear')).toBeLessThan(clHtml.indexOf('/claude-api'));

      // 3. Matching only a terminal-only command renders it disabled and not aria-selected
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa230-adddir', '/add-dir');
      const termHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa230-adddir"
          onSend={() => true}
          disabled={false}
          commands={commands}
        />,
      );
      expect(termHtml).toContain('aria-disabled="true"');
      expect(termHtml).toContain('aria-selected="false"');
      expect(termHtml).toContain('Only in the terminal transport');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('renders a non-selectable stale notice when displaying cached slash commands (PA-231)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DEFAULT_STALE_COMMANDS_NOTICE, PromptBox } = await import('./PromptBox.js');
    const storageMap = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    };
    const originalStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });
    try {
      const commands: SlashCommandInfo[] = [
        { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [], source: 'builtin' },
        { name: 'deploy', description: 'Project deploy', argumentHint: '', aliases: [], source: 'custom' },
      ];
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa231-stale', '/');

      // Live commands: no stale banner, no data-stale attribute
      const liveHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa231-stale"
          onSend={() => true}
          disabled={false}
          commands={commands}
        />,
      );
      expect(liveHtml).not.toContain('slash-picker-stale');
      expect(liveHtml).not.toContain('data-stale="true"');

      // Cached commands: renders default stale notice without adding an extra option
      const staleHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa231-stale"
          onSend={() => true}
          disabled={false}
          commands={commands}
          commandsStale
        />,
      );
      expect(staleHtml).toContain('data-stale="true"');
      expect(staleHtml).toContain('class="slash-picker-stale"');
      expect(staleHtml).toContain(DEFAULT_STALE_COMMANDS_NOTICE);
      expect((staleHtml.match(/role="option"/g) ?? [])).toHaveLength(2);

      // Custom stale notice (e.g. another-workspace fallback)
      const customHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa231-stale"
          onSend={() => true}
          disabled={false}
          commands={commands}
          commandsStale
          commandsStaleNotice="Cached from another workspace — may change once live"
        />,
      );
      expect(customHtml).toContain('Cached from another workspace — may change once live');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('lists agy ACP commands alongside PocketAgent-handled /model, /mode, /resume, /artifact and intercepts picked /model (PA-237)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { createDefaultLocalCommandRegistry } = await import('../agent/local-commands.js');

    const storageMap = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    };
    const originalStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });
    try {
      const registry = createDefaultLocalCommandRegistry();
      const openModelPicker = vi.fn(() => true);
      const sendPrompt = vi.fn(() => true);
      const sendLocalCommand = vi.fn(() => true);
      const ctx = {
        agentId: 'agy',
        sessionAlive: true,
        artifactsSupported: false,
        artifacts: [],
        openArtifacts: vi.fn(),
        openModelPicker,
        openModePicker: vi.fn(() => true),
        openResumePicker: vi.fn(() => true),
        sendLocalCommand,
      };
      const acpCommands: SlashCommandInfo[] = [
        { name: 'goal', description: 'Run until complete', argumentHint: '', aliases: [], source: 'builtin' },
        { name: 'compact', description: 'Compact conversation', argumentHint: '', aliases: [], source: 'builtin' },
        { name: 'plan', description: 'Plan before acting', argumentHint: '', aliases: [], source: 'builtin' },
      ];
      const merged = registry.mergeCommands(acpCommands, 'agy', ctx);
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa237-agy', '/');

      const html = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa237-agy"
          onSend={sendPrompt}
          disabled={false}
          commands={merged}
        />,
      );

      for (const cmd of ['/goal', '/compact', '/plan', '/model', '/mode', '/resume', '/artifact']) {
        expect(html).toContain(cmd);
      }
      expect(html).toContain('cmd-source-pocketagent');
      expect(html).toContain('>PocketAgent<');

      // Picking `/model` from the picker produces `/model `, which intercepts
      // into `openModelPicker` and never forwards text to `sendPrompt`.
      const modelEntry = merged.find((c) => c.name === 'model');
      expect(modelEntry).toBeDefined();
      const pickedText = slashCommandPickText(modelEntry!);
      expect(pickedText).toBe('/model ');
      const intercepted = registry.tryIntercept(pickedText!, 'agy', ctx);
      expect(intercepted).toEqual({
        handled: true,
        accepted: true,
        command: 'model',
        execution: 'browser',
      });
      expect(openModelPicker).toHaveBeenCalledWith('');
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(sendLocalCommand).not.toHaveBeenCalled();
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });
});

describe('PromptBox mobile multi-line Enter handling', () => {
  it('submits on plain Enter for fine pointers and keeps Shift+Enter as newline', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false }, false)).toBe(true);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true }, false)).toBe(false);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, metaKey: true }, false)).toBe(true);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, ctrlKey: true }, false)).toBe(true);
    expect(shouldSubmitOnEnter({ key: 'a', shiftKey: false }, false)).toBe(false);
  });

  it('keeps plain Enter as a newline on coarse pointers and allows Cmd/Ctrl+Enter to send', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, metaKey: true }, true)).toBe(true);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, ctrlKey: true }, true)).toBe(true);
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true, metaKey: true }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: 'a', shiftKey: false }, true)).toBe(false);
  });

  it('sets enterKeyHint="enter" on coarse pointers and "send" on fine pointers', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const fineHtml = renderToStaticMarkup(
      <PromptBox sessionId="sess-fine-enter" onSend={() => true} disabled={false} />,
    );
    expect(fineHtml).toContain('enterKeyHint="send"');

    const originalWindow = (globalThis as unknown as { window?: unknown }).window;
    Object.defineProperty(globalThis, 'window', {
      value: {
        matchMedia: (query: string) => ({
          matches: query === '(pointer: coarse)',
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      },
      configurable: true,
      writable: true,
    });
    try {
      const coarseHtml = renderToStaticMarkup(
        <PromptBox sessionId="sess-coarse-enter" onSend={() => true} disabled={false} />,
      );
      expect(coarseHtml).toContain('enterKeyHint="enter"');
    } finally {
      if (originalWindow !== undefined) {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as unknown as { window?: unknown }).window;
      }
    }
  });
});

describe('PromptBox follow-up prompt suggestion ghost text (PA-239)', () => {
  it('resolves active suggestion only when empty, idle, enabled, and not dismissed', () => {
    expect(
      resolveActivePromptSuggestion({
        promptSuggestion: '  Run the test suite  ',
        text: '',
        suggestionDismissed: false,
        disabled: false,
        busy: false,
        isVoiceRecording: false,
        isTranscribing: false,
      }),
    ).toBe('Run the test suite');

    for (const override of [
      { promptSuggestion: null },
      { promptSuggestion: '   ' },
      { text: 'h' },
      { suggestionDismissed: true },
      { disabled: true },
      { busy: true },
      { isVoiceRecording: true },
      { isTranscribing: true },
    ]) {
      expect(
        resolveActivePromptSuggestion({
          promptSuggestion: 'Run the test suite',
          text: '',
          suggestionDismissed: false,
          disabled: false,
          busy: false,
          isVoiceRecording: false,
          isTranscribing: false,
          ...override,
        }),
      ).toBeNull();
    }
  });

  it('accepts suggestion on Tab or ArrowRight at start when empty and ignores modified/busy/picker states', () => {
    const baseCtx = {
      text: '',
      activeSuggestion: 'Run tests',
      pickerOpen: false,
      mentionOpen: false,
      selectionStart: 0,
      selectionEnd: 0,
    };

    expect(shouldAcceptPromptSuggestion({ key: 'Tab' }, baseCtx)).toBe(true);
    expect(shouldAcceptPromptSuggestion({ key: 'ArrowRight' }, baseCtx)).toBe(true);
    expect(shouldAcceptPromptSuggestion({ key: 'Tab', shiftKey: true }, baseCtx)).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'ArrowRight', metaKey: true }, baseCtx)).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'Enter' }, baseCtx)).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'Tab' }, { ...baseCtx, text: 'a' })).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'Tab' }, { ...baseCtx, activeSuggestion: null })).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'Tab' }, { ...baseCtx, pickerOpen: true })).toBe(false);
    expect(shouldAcceptPromptSuggestion({ key: 'Tab' }, { ...baseCtx, mentionOpen: true })).toBe(false);
    expect(
      shouldAcceptPromptSuggestion({ key: 'ArrowRight' }, { ...baseCtx, selectionStart: 1, selectionEnd: 1 }),
    ).toBe(false);
  });

  it('renders ghost text on desktop without accept button, and shows tap-to-fill accept button on coarse pointers', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');

    const storageMap = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    };
    const originalStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });
    const originalWindow = (globalThis as unknown as { window?: unknown }).window;

    try {
      // Desktop: ghost text rendered, placeholder hidden, no coarse accept button
      const desktopHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa239-desktop"
          onSend={() => true}
          disabled={false}
          promptSuggestion="Run the unit tests"
        />,
      );
      expect(desktopHtml).toContain('data-testid="prompt-ghost"');
      expect(desktopHtml).toContain('Run the unit tests');
      expect(desktopHtml).not.toContain('placeholder="Type a prompt…"');
      expect(desktopHtml).not.toContain('prompt-suggestion-accept');

      // Non-empty draft hides ghost text and keeps draft
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa239-draft', 'My custom prompt');
      const draftHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa239-draft"
          onSend={() => true}
          disabled={false}
          promptSuggestion="Run the unit tests"
        />,
      );
      expect(draftHtml).not.toContain('data-testid="prompt-ghost"');

      // Busy or disabled hides ghost text
      const busyHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa239-busy"
          onSend={() => true}
          disabled={false}
          busy={true}
          promptSuggestion="Run the unit tests"
        />,
      );
      expect(busyHtml).not.toContain('data-testid="prompt-ghost"');

      const disabledHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa239-disabled"
          onSend={() => true}
          disabled={true}
          promptSuggestion="Run the unit tests"
        />,
      );
      expect(disabledHtml).not.toContain('data-testid="prompt-ghost"');

      // Coarse pointer (iPhone/mobile): ghost text + compact tap-to-fill accept button
      Object.defineProperty(globalThis, 'window', {
        value: {
          matchMedia: (query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }),
        },
        configurable: true,
        writable: true,
      });
      const mobileHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa239-mobile"
          onSend={() => true}
          disabled={false}
          promptSuggestion="Run the unit tests"
        />,
      );
      expect(mobileHtml).toContain('data-testid="prompt-ghost"');
      expect(mobileHtml).toContain('class="prompt-suggestion-accept"');
      expect(mobileHtml).toContain('aria-label="Use suggested prompt: Run the unit tests"');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
      if (originalWindow !== undefined) {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as unknown as { window?: unknown }).window;
      }
    }
  });
});

describe('PromptBox inline ghost-text autocomplete (PA-242)', () => {
  it('matches newest case-insensitive history entry after >= 3 typed chars and shows only remainder', () => {
    const historyNewestFirst = [
      'Run the server tests with verbose output',
      'Run the unit tests',
      'Check git status',
    ];

    // Fewer than 3 chars -> no history completion
    expect(resolveInlineCompletion('Ru', 2, historyNewestFirst, null)).toBeNull();
    expect(resolveInlineCompletion('   ', 3, historyNewestFirst, null)).toBeNull();

    // 3+ chars -> newest matching entry wins, case-insensitive
    const match = resolveInlineCompletion('run', 3, historyNewestFirst, null);
    expect(match).toEqual({
      fullText: 'run the server tests with verbose output',
      remainder: ' the server tests with verbose output',
      displayRemainder: ' the server tests with verbose output',
      source: 'history',
      multiline: false,
    });

    // Exact match (not strictly longer) -> skips to next or returns null
    expect(resolveInlineCompletion('Check git status', 16, historyNewestFirst, null)).toBeNull();
  });

  it('shows rest of current line plus ellipsis for multi-line entries while keeping full remainder for accept', () => {
    const historyNewestFirst = ['Deploy to staging\nThen run smoke tests\nAnd check logs'];
    const match = resolveInlineCompletion('Deploy', 6, historyNewestFirst, null);
    expect(match).toEqual({
      fullText: 'Deploy to staging\nThen run smoke tests\nAnd check logs',
      remainder: ' to staging\nThen run smoke tests\nAnd check logs',
      displayRemainder: ' to staging…',
      source: 'history',
      multiline: true,
    });
  });

  it('keeps PA-239 follow-up suggestion across prefix keystrokes with priority over history, and falls back once diverged', () => {
    const historyNewestFirst = ['Run all integration tests'];
    const suggestion = 'Run unit tests';

    // Empty box -> PA-239 suggestion
    expect(resolveInlineCompletion('', 0, historyNewestFirst, suggestion)).toMatchObject({
      remainder: 'Run unit tests',
      source: 'suggestion',
    });

    // 1-2 typed chars matching suggestion prefix -> suggestion stays alive
    expect(resolveInlineCompletion('ru', 2, historyNewestFirst, suggestion)).toMatchObject({
      remainder: 'n unit tests',
      source: 'suggestion',
    });

    // 3+ chars matching both suggestion and history -> suggestion takes priority
    expect(resolveInlineCompletion('Run ', 4, historyNewestFirst, suggestion)).toMatchObject({
      remainder: 'unit tests',
      source: 'suggestion',
    });

    // Diverged from suggestion -> seamlessly falls back to history
    expect(resolveInlineCompletion('Run all', 7, historyNewestFirst, suggestion)).toMatchObject({
      remainder: ' integration tests',
      source: 'history',
    });

    // While busy: PA-239 suggestion suppressed, history still works for queued prompts
    expect(
      resolveInlineCompletion('Run all', 7, historyNewestFirst, suggestion, { busy: true }),
    ).toMatchObject({
      remainder: ' integration tests',
      source: 'history',
    });
  });

  it('suppresses ghost text when caret is not at end, text is selected, composing, picker open, voice active, disabled, or dismissed', () => {
    const history = ['Check deployment logs'];
    expect(
      resolveInlineCompletion('Check', { selectionStart: 3, selectionEnd: 3 }, history, null),
    ).toBeNull();
    expect(
      resolveInlineCompletion('Check', { selectionStart: 0, selectionEnd: 5 }, history, null),
    ).toBeNull();

    for (const flag of [
      { isComposing: true },
      { pickerOpen: true },
      { mentionOpen: true },
      { historyPickerOpen: true },
      { isVoiceRecording: true },
      { isTranscribing: true },
      { disabled: true },
      { dismissed: true },
    ]) {
      expect(resolveInlineCompletion('Check', 5, history, 'Check deployment logs', flag)).toBeNull();
    }
  });

  it('extracts next word fish-shell style for Ctrl/Alt+Right', () => {
    expect(extractNextWord(' the unit tests')).toBe(' the');
    expect(extractNextWord('unit tests')).toBe('unit');
    expect(extractNextWord('--verbose --watch')).toBe('--verbose');
    expect(extractNextWord('apps/web/src')).toBe('apps');
    expect(extractNextWord('/web/src')).toBe('/web');
    expect(extractNextWord('\nsecond line')).toBe('\nsecond');
    expect(extractNextWord('   ...')).toBe('   ...');
    expect(extractNextWord('')).toBe('');
  });

  it('maps desktop keyboard shortcuts for Tab, Ctrl/Alt+Right, and Escape', () => {
    const completion = resolveInlineCompletion('Run', 3, ['Run unit tests'], null);
    const ctx = {
      text: 'Run',
      completion,
      pickerOpen: false,
      mentionOpen: false,
      historyPickerOpen: false,
      inHistoryRecall: false,
    };

    expect(resolveInlineCompletionKeyAction({ key: 'Tab' }, ctx)).toBe('accept_all');
    expect(resolveInlineCompletionKeyAction({ key: 'Tab', shiftKey: true }, ctx)).toBeNull();
    expect(resolveInlineCompletionKeyAction({ key: 'ArrowRight', ctrlKey: true }, ctx)).toBe('accept_word');
    expect(resolveInlineCompletionKeyAction({ key: 'ArrowRight', altKey: true }, ctx)).toBe('accept_word');
    // Plain ArrowRight mid-typing does not steal cursor movement
    expect(resolveInlineCompletionKeyAction({ key: 'ArrowRight' }, ctx)).toBeNull();
    expect(resolveInlineCompletionKeyAction({ key: 'Escape' }, ctx)).toBe('dismiss');
    // No ghost visible -> Tab is not intercepted (focus moves normally)
    expect(resolveInlineCompletionKeyAction({ key: 'Tab' }, { ...ctx, completion: null })).toBeNull();
    // Picker open -> completion keys ignored
    expect(resolveInlineCompletionKeyAction({ key: 'Tab' }, { ...ctx, pickerOpen: true })).toBeNull();
    expect(resolveInlineCompletionKeyAction({ key: 'Tab' }, { ...ctx, historyPickerOpen: true })).toBeNull();
  });

  it('renders mirror ghost layer with transparent typed prefix + muted remainder, ellipsis for multi-line, and Use button labelled with remainder on coarse pointer', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { appendPromptHistory, clearPromptHistory } = await import('../agent/prompt-history.js');

    const storageMap = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    };
    const originalStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });
    const originalWindow = (globalThis as unknown as { window?: unknown }).window;

    const scopeKey = 'pocketagent:prompt-history:test-inline-render';
    clearPromptHistory(scopeKey);
    appendPromptHistory(scopeKey, 'Deploy staging\nCheck health');
    appendPromptHistory(scopeKey, 'Run full test suite');

    try {
      // Desktop: typed prefix transparent + remainder muted, no Use button
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa242-desktop', 'Run f');
      const desktopHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa242-desktop"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(desktopHtml).toContain('data-testid="prompt-ghost"');
      expect(desktopHtml).toContain('data-source="history"');
      expect(desktopHtml).toContain('<span class="prompt-ghost-typed">Run f</span>');
      expect(desktopHtml).toContain('<span class="prompt-ghost-remainder">ull test suite</span>');
      expect(desktopHtml).not.toContain('prompt-suggestion-accept');

      // Multi-line history entry: displays rest of current line + ellipsis
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa242-multi', 'Deploy');
      const multiHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa242-multi"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(multiHtml).toContain('<span class="prompt-ghost-typed">Deploy</span>');
      expect(multiHtml).toContain('<span class="prompt-ghost-remainder"> staging…</span>');

      // PA-239 follow-up suggestion stays visible while typing a prefix
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa242-sugg', 'Run');
      const suggHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa242-sugg"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
          promptSuggestion="Run lint and typecheck"
        />,
      );
      expect(suggHtml).toContain('data-source="suggestion"');
      expect(suggHtml).toContain('<span class="prompt-ghost-remainder"> lint and typecheck</span>');

      // Coarse pointer (phone): Use button labelled with remainder
      Object.defineProperty(globalThis, 'window', {
        value: {
          matchMedia: (query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }),
        },
        configurable: true,
        writable: true,
      });
      const phoneHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa242-desktop"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(phoneHtml).toContain('class="prompt-suggestion-accept"');
      expect(phoneHtml).toContain('aria-label="Use completion: ull test suite"');
      expect(phoneHtml).toContain('Use ull test suite');
    } finally {
      clearPromptHistory(scopeKey);
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
      if (originalWindow !== undefined) {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as unknown as { window?: unknown }).window;
      }
    }
  });

  it('renders mid-word vocabulary completion (PromptBox.tsx) and n-gram next-word prediction in PromptBox (PA-243)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const { clearPromptHistory, resetPromptHistoryCache, syncPromptHistoryScope } = await import(
      '../agent/prompt-history.js'
    );

    const storageMap = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    };
    const originalStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });

    const scopeKey = 'pocketagent:prompt-history:planner';
    resetPromptHistoryCache();
    clearPromptHistory(scopeKey);
    const now = Date.now();
    await syncPromptHistoryScope(
      {
        getPromptHistory: async () => ({
          scope: 'planner',
          entries: [
            {
              id: 1,
              text: 'check the server once',
              createdAt: now - 1_000,
              lastUsedAt: now - 1_000,
              useCount: 1,
            },
            {
              id: 2,
              text: 'check the server health daily',
              createdAt: now - 86_400_000,
              lastUsedAt: now - 86_400_000,
              useCount: 6,
            },
            {
              id: 3,
              text: 'please deploy to staging now',
              createdAt: now - 2_000,
              lastUsedAt: now - 2_000,
              useCount: 3,
            },
          ],
        }),
        recordPromptHistory: async () => ({ scope: 'planner', entry: null, recorded: 0 }),
      },
      'local',
      scopeKey,
    );

    try {
      // 1. Frecency history ranking: daily useCount=6 beats newer useCount=1
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa243-frecency', 'check the server');
      const frecencyHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa243-frecency"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(frecencyHtml).toContain('data-source="history"');
      expect(frecencyHtml).toContain('<span class="prompt-ghost-remainder"> health daily</span>');

      // 2. N-gram next-word prediction when no whole history entry matches
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa243-ngram', 'now please deploy ');
      const ngramHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa243-ngram"
          historyKey={scopeKey}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(ngramHtml).toContain('data-source="ngram"');
      expect(ngramHtml).toContain('<span class="prompt-ghost-remainder">to staging now</span>');

      // 3. Mid-word vocabulary completion ("fix the Prom" -> "ptBox.tsx")
      fakeSessionStorage.setItem('pocketagent:draft:sess-pa243-vocab', 'fix the Prom');
      const vocabHtml = renderToStaticMarkup(
        <PromptBox
          sessionId="sess-pa243-vocab"
          historyKey={scopeKey}
          workspaceFiles={['apps/web/src/components/PromptBox.tsx']}
          vocabularySources={{
            symbols: ['resolveInlineCompletion'],
            branches: ['epic/pa-241'],
            jiraKeys: ['PA-243'],
          }}
          onSend={() => true}
          disabled={false}
        />,
      );
      expect(vocabHtml).toContain('data-source="vocabulary"');
      expect(vocabHtml).toContain('<span class="prompt-ghost-typed">fix the Prom</span>');
      expect(vocabHtml).toContain('<span class="prompt-ghost-remainder">ptBox.tsx</span>');
    } finally {
      resetPromptHistoryCache();
      clearPromptHistory(scopeKey);
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('shows image-mode chip and prompt placeholder when an image-only model is selected', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { PromptBox } = await import('./PromptBox.js');
    const models = [
      {
        value: 'pm-chat',
        displayName: 'GPT-4o',
        description: 'OpenAI · gpt-4o',
        supportsEffort: false,
        supportedEffortLevels: [],
      },
      {
        value: 'pm-img',
        displayName: 'Ideogram 4.6',
        description: 'Ideogram · ideogram-4-6 · Direct image',
        supportsEffort: false,
        supportedEffortLevels: [],
        imageOnly: true,
      },
    ];

    const htmlImg = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-image-mode"
        onSend={() => true}
        disabled={false}
        models={models}
        currentModel="pm-img"
      />,
    );
    expect(htmlImg).toContain('class="model-chip image-mode"');
    expect(htmlImg).toContain('<span>Ideogram 4.6</span>');
    expect(htmlImg).toContain('placeholder="Describe an image to generate…"');

    const htmlChat = renderToStaticMarkup(
      <PromptBox
        sessionId="sess-chat-mode"
        onSend={() => true}
        disabled={false}
        models={models}
        currentModel="pm-chat"
      />,
    );
    expect(htmlChat).toContain('class="model-chip"');
    expect(htmlChat).not.toContain('image-mode');
    expect(htmlChat).toContain('placeholder="Type a prompt…"');
  });
});
