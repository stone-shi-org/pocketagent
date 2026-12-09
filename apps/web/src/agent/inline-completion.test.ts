import { describe, expect, it } from 'vitest';
import type { SlashCommandInfo } from '@pocketagent/protocol';
import {
  FRECENCY_HALF_LIFE_MS,
  NGRAM_MIN_COUNT,
  NGRAM_MIN_SHARE,
  buildCompletionVocabulary,
  buildNgramTable,
  extractBranchNames,
  extractJiraKeys,
  extractJiraKeysFromBranch,
  extractSymbolsFromText,
  extractTrailingToken,
  extractTranscriptVocabulary,
  findBestFrecencyMatch,
  matchVocabularyToken,
  predictNextWords,
  rankHistoryByFrecency,
  resolveInlineCompletion,
  scoreFrecency,
  tokenizePromptLines,
  type FrecencyHistoryEntry,
} from './inline-completion.js';
import type { TranscriptItem } from './transcript.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('PA-243 frecency scoring and ranking', () => {
  it('ranks a frequently sent daily prompt ahead of a one-off prompt sent yesterday or today', () => {
    const now = 1_800_000_000_000;
    const onceYesterday: FrecencyHistoryEntry = {
      text: 'run the migration script once',
      useCount: 1,
      lastUsedAt: now - DAY_MS,
    };
    const onceJustNow: FrecencyHistoryEntry = {
      text: 'run the ad-hoc debug check',
      useCount: 1,
      lastUsedAt: now - 60_000,
    };
    const dailyPrompt: FrecencyHistoryEntry = {
      text: 'run the unit tests and check coverage',
      useCount: 7,
      lastUsedAt: now - DAY_MS,
    };

    expect(scoreFrecency(dailyPrompt, now)).toBeGreaterThan(scoreFrecency(onceYesterday, now));
    expect(scoreFrecency(dailyPrompt, now)).toBeGreaterThan(scoreFrecency(onceJustNow, now));

    // Even when ordered newest-first (onceJustNow first), frecency picks the daily prompt.
    const ranked = rankHistoryByFrecency([onceJustNow, onceYesterday, dailyPrompt], now);
    expect(ranked.map((e) => e.text)).toEqual([
      dailyPrompt.text,
      onceJustNow.text,
      onceYesterday.text,
    ]);

    expect(findBestFrecencyMatch([onceJustNow, onceYesterday, dailyPrompt], 'run the', now)).toBe(
      dailyPrompt.text,
    );
  });

  it('decays very old prompts below recent ones even if used heavily in the distant past', () => {
    const now = 1_800_000_000_000;
    const ancientHeavy: FrecencyHistoryEntry = {
      text: 'deploy legacy monolith',
      useCount: 25,
      lastUsedAt: now - 40 * DAY_MS,
    };
    const recentOnce: FrecencyHistoryEntry = {
      text: 'deploy staging cluster',
      useCount: 1,
      lastUsedAt: now - DAY_MS,
    };

    expect(scoreFrecency(recentOnce, now)).toBeGreaterThan(scoreFrecency(ancientHeavy, now));
    expect(findBestFrecencyMatch([ancientHeavy, recentOnce], 'deploy', now)).toBe(
      recentOnce.text,
    );
  });

  it('breaks frecency ties in favor of the most recent lastUsedAt', () => {
    const now = 1_800_000_000_000;
    // Construct two entries with identical score:
    // A: useCount = 3 (log2(4) = 2), age = 1 half-life (decay = 0.5) => score = 1.0
    // B: useCount = 1 (log2(2) = 1), age = 0 (decay = 1.0) => score = 1.0
    const olderHigherCount: FrecencyHistoryEntry = {
      text: 'check server health',
      useCount: 3,
      lastUsedAt: now - FRECENCY_HALF_LIFE_MS,
    };
    const newerLowerCount: FrecencyHistoryEntry = {
      text: 'check server logs',
      useCount: 1,
      lastUsedAt: now,
    };

    expect(scoreFrecency(olderHigherCount, now)).toBeCloseTo(scoreFrecency(newerLowerCount, now), 12);
    expect(findBestFrecencyMatch([olderHigherCount, newerLowerCount], 'check server', now)).toBe(
      newerLowerCount.text,
    );
  });
});

describe('PA-243 n-gram next-word predictor', () => {
  it('tokenizes multi-line prompts without bridging context across line breaks', () => {
    expect(tokenizePromptLines('deploy to staging\nverify health now')).toEqual([
      ['deploy', 'to', 'staging'],
      ['verify', 'health', 'now'],
    ]);
    const table = buildNgramTable([
      { text: 'deploy to staging\nverify health now', useCount: 3 },
    ]);
    // "to staging" must NOT predict "verify" across the newline.
    expect(predictNextWords(table, ['to', 'staging'])).toBeNull();
  });

  it('predicts 1-3 next words from 2-3 word contexts and prefers 3-word context over 2-word backoff', () => {
    const table = buildNgramTable([
      { text: 'please run the unit tests and lint', useCount: 3 },
      { text: 'always run the integration suite now', useCount: 3 },
      { text: 'check the Docker build logs right away', useCount: 4 },
    ]);

    // 3-word contexts disambiguate "please run the" vs "always run the"
    expect(predictNextWords(table, ['please', 'run', 'the'])).toEqual(['unit', 'tests', 'and']);
    expect(predictNextWords(table, ['always', 'run', 'the'])).toEqual(['integration', 'suite', 'now']);

    // 2-word context backoff preserves casing ("Docker")
    expect(predictNextWords(table, ['check', 'the'])).toEqual(['Docker', 'build', 'logs']);
    expect(predictNextWords(table, ['check', 'the'], { maxWords: 2 })).toEqual(['Docker', 'build']);
  });

  it('suppresses low-count and low-share continuations (no noisy predictions)', () => {
    const table = buildNgramTable([
      // Single occurrence: below NGRAM_MIN_COUNT (2)
      { text: 'inspect the rare single occurrence phrase', useCount: 1 },
      // 50/50 split (2 vs 2): share = 0.5 < NGRAM_MIN_SHARE (0.6)
      { text: 'fix the build pipeline', useCount: 2 },
      { text: 'fix the auth handler', useCount: 2 },
      // Clear majority (3 vs 1): count = 3 >= 2, share = 0.75 >= 0.6
      { text: 'review the pull request diff', useCount: 3 },
      { text: 'review the design doc', useCount: 1 },
    ]);

    expect(table.minCount).toBe(NGRAM_MIN_COUNT);
    expect(table.minShare).toBe(NGRAM_MIN_SHARE);
    expect(predictNextWords(table, ['inspect', 'the'])).toBeNull();
    expect(predictNextWords(table, ['fix', 'the'])).toBeNull();
    expect(predictNextWords(table, ['review', 'the'])).toEqual(['pull', 'request', 'diff']);
  });

  it('continues active confident predictions when given a mid-word prefixFilter', () => {
    const table = buildNgramTable([
      { text: 'please run the unit tests', useCount: 3 },
    ]);
    expect(predictNextWords(table, ['please', 'run', 'the'], { prefixFilter: 'un' })).toEqual([
      'unit',
      'tests',
    ]);
    // Non-matching prefix returns null rather than guessing a low-confidence word
    expect(predictNextWords(table, ['please', 'run', 'the'], { prefixFilter: 'zz' })).toBeNull();
  });

  it('builds a 500-entry n-gram table well under one 16.67ms frame', () => {
    const verbs = ['fix', 'update', 'refactor', 'review', 'test', 'check', 'debug', 'add', 'clean', 'verify'];
    const targets = [
      'PromptBox.tsx',
      'inline-completion.ts',
      'prompt-history.ts',
      'AgentPane.tsx',
      'PlannerChatPane.tsx',
      'routes/prompt-history.ts',
      'db/index.ts',
      'styles.css',
    ];
    const tails = [
      'and run the full unit test suite',
      'for PA-243 autocomplete phase two',
      'before committing on epic/pa-241',
      'to make sure typecheck and lint pass',
      'with zero network requests while typing',
    ];

    const entries: FrecencyHistoryEntry[] = Array.from({ length: 500 }, (_, i) => ({
      text: `${verbs[i % verbs.length]} the ${targets[i % targets.length]} ${tails[i % tails.length]} case ${i}`,
      useCount: (i % 5) + 1,
      lastUsedAt: 1_800_000_000_000 - i * 60_000,
    }));

    // Warm up JIT once, then measure median of 5 runs
    buildNgramTable(entries);
    const samples: number[] = [];
    for (let r = 0; r < 5; r += 1) {
      const t0 = performance.now();
      const table = buildNgramTable(entries);
      const elapsedMs = performance.now() - t0;
      samples.push(elapsedMs);
      expect(table.entryCount).toBe(500);
      expect(table.tokenCount).toBeGreaterThan(4000);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    // Must stay well under a 16.67ms animation frame (target < 15ms; typically ~1-3ms).
    expect(medianMs).toBeLessThan(15);
  });
});

describe('PA-243 vocabulary extraction and mid-word token completion', () => {
  it('completes project file basenames and paths (e.g. "fix the Prom" -> "ptBox.tsx")', () => {
    const vocab = buildCompletionVocabulary({
      projectFiles: [
        'apps/web/src/components/PromptBox.tsx',
        'apps/web/src/components/PromptBox.test.tsx',
        'apps/web/src/agent/prompt-history.ts',
        'apps/web/src/styles/theme.ts',
      ],
    });

    // Exact-case + shorter basename: "Prom" -> "PromptBox.tsx" ahead of "PromptBox.test.tsx" and "prompt-history.ts"
    expect(matchVocabularyToken('Prom', vocab)?.value).toBe('PromptBox.tsx');
    // Lowercase "prom" prefers exact-case "prompt-history.ts"
    expect(matchVocabularyToken('prom', vocab)?.value).toBe('prompt-history.ts');
    // Full relative path prefix completion
    expect(matchVocabularyToken('apps/web/src/components/Prom', vocab)?.value).toBe(
      'apps/web/src/components/PromptBox.tsx',
    );
    // Common lowercase English stopword ("the") must NOT be hijacked into "theme.ts"
    expect(matchVocabularyToken('the', vocab)).toBeNull();
    // `@` mentions belong to the `@` picker, not mid-word vocabulary completion
    expect(matchVocabularyToken('@Prom', vocab)).toBeNull();
  });

  it('extracts files, symbols, Jira keys, and branch names from transcript tool calls', () => {
    const items: TranscriptItem[] = [
      {
        type: 'text',
        key: 'u1',
        role: 'user',
        text: 'Work on PA-243 in epic/pa-241',
        streaming: false,
      },
      {
        type: 'tool',
        key: 't1',
        toolUseId: 'tu1',
        name: 'Read',
        summary: 'Read PromptBox.tsx',
        filePath: '/repo/apps/web/src/components/PromptBox.tsx',
        input: {
          file_path: '/repo/apps/web/src/components/PromptBox.tsx',
          command: 'git switch feat/autocomplete-v2',
        },
        result:
          'export function resolveInlineCompletion() {}\nexport class PromptHistoryStore {}\nconst prompt_history = [];',
        resultTruncated: false,
        isError: false,
        awaitingApproval: false,
        denied: false,
      },
    ];

    const extracted = extractTranscriptVocabulary(items, ['/repo/apps/web/src/agent/ngram.ts'], '/repo');
    expect(extracted.files).toContain('apps/web/src/components/PromptBox.tsx');
    expect(extracted.files).toContain('apps/web/src/agent/ngram.ts');
    expect(extracted.symbols).toContain('resolveInlineCompletion');
    expect(extracted.symbols).toContain('PromptHistoryStore');
    expect(extracted.symbols).toContain('prompt_history');
    expect(extracted.jiraKeys).toContain('PA-243');
    expect(extracted.jiraKeys).toContain('PA-241');
    expect(extracted.branches).toContain('epic/pa-241');
    expect(extracted.branches).toContain('feat/autocomplete-v2');

    expect(extractJiraKeys('See PA-243 and OPS-12')).toEqual(['PA-243', 'OPS-12']);
    expect(extractJiraKeysFromBranch('epic/pa-241')).toEqual(['PA-241']);
    expect(extractBranchNames('git checkout -b fix/pa-999')).toContain('fix/pa-999');
    expect(extractSymbolsFromText('export interface CompletionVocabulary { byPrefix2: Map }')).toContain(
      'CompletionVocabulary',
    );
  });

  it('completes session files ahead of untouched project files, plus branches, Jira keys, symbols, and slash commands', () => {
    const commands: SlashCommandInfo[] = [
      {
        name: 'compact',
        description: 'Compact conversation',
        argumentHint: '',
        aliases: ['summarize'],
        source: 'builtin',
      },
    ];
    const vocab = buildCompletionVocabulary({
      projectFiles: ['apps/web/src/components/AlphaCard.tsx', 'apps/web/src/components/AlphaModal.tsx'],
      sessionFiles: ['apps/web/src/components/AlphaModal.tsx'],
      symbols: ['resolveInlineCompletion'],
      branches: ['epic/pa-241', 'main'],
      jiraKeys: ['PA-243'],
      commands,
    });

    // Session-touched file wins over untouched shorter project file
    expect(matchVocabularyToken('Alpha', vocab)?.value).toBe('AlphaModal.tsx');
    expect(matchVocabularyToken('resolveIn', vocab)?.value).toBe('resolveInlineCompletion');
    expect(matchVocabularyToken('epic/pa', vocab)?.value).toBe('epic/pa-241');
    expect(matchVocabularyToken('PA-2', vocab)?.value).toBe('PA-243');
    expect(matchVocabularyToken('/com', vocab)?.value).toBe('/compact');
    expect(matchVocabularyToken('/sum', vocab)?.value).toBe('/summarize');
  });

  it('extracts the trailing token cleanly across punctuation boundaries', () => {
    expect(extractTrailingToken('fix the Prom')).toBe('Prom');
    expect(extractTrailingToken('see (PA-2')).toBe('PA-2');
    expect(extractTrailingToken('check `resolveIn')).toBe('resolveIn');
    expect(extractTrailingToken('edit apps/web/src/Prom')).toBe('apps/web/src/Prom');
    expect(extractTrailingToken('trailing space ')).toBe('');
    expect(extractTrailingToken('')).toBe('');
  });
});

describe('PA-243 combined priority order in resolveInlineCompletion', () => {
  const now = 1_800_000_000_000;
  const history: FrecencyHistoryEntry[] = [
    { text: 'run the quick smoke check', useCount: 1, lastUsedAt: now - 60_000 },
    { text: 'run the full test suite', useCount: 6, lastUsedAt: now - DAY_MS },
    { text: 'please verify the deployment logs now', useCount: 3, lastUsedAt: now - 2 * DAY_MS },
  ];
  const ngramTable = buildNgramTable(history);
  const vocabulary = buildCompletionVocabulary({
    projectFiles: ['apps/web/src/components/PromptBox.tsx'],
    symbols: ['resolveInlineCompletion'],
    branches: ['epic/pa-241'],
    jiraKeys: ['PA-243'],
    commands: [
      { name: 'compact', description: 'Compact', argumentHint: '', aliases: [], source: 'builtin' },
    ],
  });

  it('enforces priority: 1) PA-239 suggestion -> 2) frecency history -> 3) n-gram / vocabulary', () => {
    // 1. PA-239 suggestion beats frecency history
    expect(
      resolveInlineCompletion('run the', 7, history, 'run the linter only', {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toMatchObject({
      source: 'suggestion',
      remainder: ' linter only',
    });

    // 2. Whole history entry (ranked by frecency: useCount=6 beats newer useCount=1)
    expect(
      resolveInlineCompletion('run the', 7, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toMatchObject({
      source: 'history',
      remainder: ' full test suite',
    });

    // 3a. Next-word n-gram prediction when no whole history entry matches
    expect(
      resolveInlineCompletion('now please verify the ', 22, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toMatchObject({
      source: 'ngram',
      remainder: 'deployment logs now',
    });

    // 3b. Mid-word continuation of an active n-gram prediction
    expect(
      resolveInlineCompletion('now please verify the dep', 25, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toMatchObject({
      source: 'ngram',
      remainder: 'loyment logs now',
    });

    // 3c. Mid-word vocabulary completion ("fix the Prom" -> "ptBox.tsx")
    expect(
      resolveInlineCompletion('fix the Prom', 12, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toMatchObject({
      source: 'vocabulary',
      remainder: 'ptBox.tsx',
      fullText: 'fix the PromptBox.tsx',
    });

    // 3d. Mid-word Jira key, branch, symbol, and slash command completion
    expect(
      resolveInlineCompletion('check PA-2', 10, history, null, { ngramTable, vocabulary, now }),
    ).toMatchObject({ source: 'vocabulary', remainder: '43' });
    expect(
      resolveInlineCompletion('merge epic/p', 12, history, null, { ngramTable, vocabulary, now }),
    ).toMatchObject({ source: 'vocabulary', remainder: 'a-241' });
    expect(
      resolveInlineCompletion('refactor resolveIn', 18, history, null, { ngramTable, vocabulary, now }),
    ).toMatchObject({ source: 'vocabulary', remainder: 'lineCompletion' });
    expect(
      resolveInlineCompletion('then run /com', 13, history, null, { ngramTable, vocabulary, now }),
    ).toMatchObject({ source: 'vocabulary', remainder: 'pact' });
  });

  it('applies all PA-242 suppression rules to n-gram and vocabulary completions', () => {
    for (const flags of [
      { isComposing: true },
      { pickerOpen: true },
      { mentionOpen: true },
      { historyPickerOpen: true },
      { isVoiceRecording: true },
      { isTranscribing: true },
      { disabled: true },
      { dismissed: true },
    ]) {
      expect(
        resolveInlineCompletion('fix the Prom', 12, history, null, {
          ...flags,
          ngramTable,
          vocabulary,
          now,
        }),
      ).toBeNull();
      expect(
        resolveInlineCompletion('now please verify the ', 22, history, null, {
          ...flags,
          ngramTable,
          vocabulary,
          now,
        }),
      ).toBeNull();
    }

    // Non-end caret or text selection suppresses both
    expect(
      resolveInlineCompletion('fix the Prom', { selectionStart: 5, selectionEnd: 5 }, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toBeNull();
    expect(
      resolveInlineCompletion('fix the Prom', { selectionStart: 0, selectionEnd: 12 }, history, null, {
        ngramTable,
        vocabulary,
        now,
      }),
    ).toBeNull();
  });

  it('PA-244: model continuation only fills an empty ghost, never replaces phase 1-2 ghosts, and discards stale answers', () => {
    const modelCompletion = {
      baseText: 'inspect the ',
      remainder: 'container memory limits',
    };

    // Empty phase 1-2 -> shows model continuation (including trailing-space text)
    expect(
      resolveInlineCompletion('inspect the ', 12, history, null, {
        ngramTable,
        vocabulary,
        modelCompletion,
        now,
      }),
    ).toMatchObject({
      source: 'model',
      remainder: 'container memory limits',
      fullText: 'inspect the container memory limits',
    });

    // Continues smoothly while user types into the predicted suffix
    expect(
      resolveInlineCompletion('inspect the cont', 16, history, null, {
        ngramTable,
        vocabulary,
        modelCompletion,
        now,
      }),
    ).toMatchObject({
      source: 'model',
      remainder: 'ainer memory limits',
    });

    // Diverged text discards the model continuation
    expect(
      resolveInlineCompletion('inspect the disk', 16, history, null, {
        ngramTable,
        vocabulary,
        modelCompletion,
        now,
      }),
    ).toBeNull();

    // Never replaces an existing history, n-gram, vocabulary, or PA-239 suggestion ghost
    expect(
      resolveInlineCompletion('fix the Prom', 12, history, null, {
        ngramTable,
        vocabulary,
        modelCompletion: { baseText: 'fix the Prom', remainder: 'ise chain' },
        now,
      }),
    ).toMatchObject({ source: 'vocabulary', remainder: 'ptBox.tsx' });

    expect(
      resolveInlineCompletion('now please verify the ', 22, history, null, {
        ngramTable,
        vocabulary,
        modelCompletion: { baseText: 'now please verify the ', remainder: 'other thing' },
        now,
      }),
    ).toMatchObject({ source: 'ngram', remainder: 'deployment logs now' });

    expect(
      resolveInlineCompletion('check', 5, history, 'check the tests now', {
        ngramTable,
        vocabulary,
        modelCompletion: { baseText: 'check', remainder: ' something else' },
        now,
      }),
    ).toMatchObject({ source: 'suggestion', remainder: ' the tests now' });

    // Respects all epic suppression gates
    for (const flags of [
      { isComposing: true },
      { pickerOpen: true },
      { mentionOpen: true },
      { historyPickerOpen: true },
      { isVoiceRecording: true },
      { disabled: true },
      { dismissed: true },
    ]) {
      expect(
        resolveInlineCompletion('inspect the ', 12, history, null, {
          ...flags,
          modelCompletion,
          now,
        }),
      ).toBeNull();
    }
  });
});
