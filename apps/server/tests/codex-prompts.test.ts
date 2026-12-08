import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expandCodexCustomPrompt,
  loadCodexCustomPrompts,
  parseCodexPromptFile,
  tokenizeCodexPromptArgs,
} from '../src/sessions/codex-prompts.js';

describe('codex-prompts (PA-234)', () => {
  const tempDirs: string[] = [];

  function makeTempPromptsDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-codex-prompts-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('parseCodexPromptFile', () => {
    it('parses YAML frontmatter description and argument-hint', () => {
      const raw = [
        '---',
        'description: "Draft a pull request description"',
        'argument-hint: "<base-branch> [focus]"',
        '---',
        '',
        'Draft a PR targeting $1 with focus on $2.',
      ].join('\n');

      const parsed = parseCodexPromptFile(raw, 'draft-pr.md');
      expect(parsed).toMatchObject({
        stem: 'draft-pr',
        commandName: 'prompts:draft-pr',
        description: 'Draft a pull request description',
        argumentHint: '<base-branch> [focus]',
        body: 'Draft a PR targeting $1 with focus on $2.',
        namedPlaceholders: [],
        hasPositionalPlaceholders: true,
      });
    });

    it('derives named placeholder hints when frontmatter is absent', () => {
      const parsed = parseCodexPromptFile('Inspect $FILE on branch $BRANCH and explain $$COST.', 'inspect.md');
      expect(parsed).toMatchObject({
        stem: 'inspect',
        commandName: 'prompts:inspect',
        description: 'Custom prompt (inspect.md)',
        argumentHint: 'FILE=<value> BRANCH=<value>',
        namedPlaceholders: ['FILE', 'BRANCH'],
        hasPositionalPlaceholders: false,
      });
    });

    it('rejects non-markdown filenames, invalid stems, and empty bodies', () => {
      expect(parseCodexPromptFile('hello', 'notes.txt')).toBeNull();
      expect(parseCodexPromptFile('   \n  ', 'empty.md')).toBeNull();
      expect(parseCodexPromptFile('---\ndescription: only frontmatter\n---\n', 'blank.md')).toBeNull();
      expect(parseCodexPromptFile('hello', 'bad name.md')).toBeNull();
    });
  });

  describe('loadCodexCustomPrompts', () => {
    it('loads only top-level .md files from a temp directory sorted by stem', async () => {
      const dir = makeTempPromptsDir();
      fs.writeFileSync(path.join(dir, 'zebra.md'), 'Run zebra on $ARGUMENTS');
      fs.writeFileSync(
        path.join(dir, 'alpha.md'),
        '---\ndescription: Alpha helper\n---\nReview $1',
      );
      fs.writeFileSync(path.join(dir, 'ignore.txt'), 'Not markdown');
      fs.mkdirSync(path.join(dir, 'nested'));
      fs.writeFileSync(path.join(dir, 'nested', 'deep.md'), 'Should not be scanned');

      const prompts = await loadCodexCustomPrompts(dir);
      expect(prompts.map((p) => p.commandName)).toEqual(['prompts:alpha', 'prompts:zebra']);
      expect(prompts[0]?.description).toBe('Alpha helper');
    });

    it('returns an empty list when the prompts directory does not exist', async () => {
      const prompts = await loadCodexCustomPrompts(path.join(os.tmpdir(), 'pa-does-not-exist-codex-prompts'));
      expect(prompts).toEqual([]);
    });
  });

  describe('tokenizeCodexPromptArgs', () => {
    it('splits whitespace while respecting single and double quoted strings', () => {
      expect(tokenizeCodexPromptArgs('one "two words" \'three words\' four')).toEqual({
        ok: true,
        tokens: ['one', 'two words', 'three words', 'four'],
      });
    });

    it('reports unclosed quotes cleanly', () => {
      const res = tokenizeCodexPromptArgs('one "unclosed');
      expect(res.ok).toBe(false);
    });
  });

  describe('expandCodexCustomPrompt', () => {
    it('expands positional $1..$9, $ARGUMENTS, and $$ escapes in a single pass', () => {
      const prompt = parseCodexPromptFile(
        'First=$1 Second=$2 Third=$3 All=$ARGUMENTS Literal=$$1',
        'pos.md',
      )!;

      // Single-pass guarantee: `$2` inside the value of `$1` must NOT be re-expanded.
      const expanded = expandCodexCustomPrompt(prompt, '"literal $2 $ARGUMENTS" second-arg');
      expect(expanded).toEqual({
        ok: true,
        text: 'First=literal $2 $ARGUMENTS Second=second-arg Third= All="literal $2 $ARGUMENTS" second-arg Literal=$1',
      });
    });

    it('expands named KEY=VALUE arguments including quoted values', () => {
      const prompt = parseCodexPromptFile(
        'Compare $FILE against $BASE with note: $NOTE',
        'compare.md',
      )!;

      const expanded = expandCodexCustomPrompt(
        prompt,
        'FILE=apps/server/src/app.ts BASE=main NOTE="check auth flow"',
      );
      expect(expanded).toEqual({
        ok: true,
        text: 'Compare apps/server/src/app.ts against main with note: check auth flow',
      });
    });

    it('fails with a clear usage error when required named arguments are missing', () => {
      const prompt = parseCodexPromptFile('Review $FILE on $BRANCH', 'named.md')!;
      const res = expandCodexCustomPrompt(prompt, 'FILE=index.ts');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('$BRANCH');
        expect(res.error).toContain('FILE=<value> BRANCH=<value>');
      }
    });

    it('appends trailing arguments when a template has no placeholders', () => {
      const prompt = parseCodexPromptFile('Summarize recent git changes concisely.', 'sum.md')!;
      expect(expandCodexCustomPrompt(prompt, '')).toEqual({
        ok: true,
        text: 'Summarize recent git changes concisely.',
      });
      expect(expandCodexCustomPrompt(prompt, 'focus on tests')).toEqual({
        ok: true,
        text: 'Summarize recent git changes concisely.\n\nfocus on tests',
      });
    });
  });
});
