import { describe, expect, it } from 'vitest';
import {
  buildWordDictionary,
  countPersonalWords,
  extractDictionaryToken,
  matchDictionaryWord,
} from './dictionary.js';
import { buildCompletionVocabulary } from './vocabulary.js';
import { resolveInlineCompletion } from './inline-completion.js';

const WORDS = [
  'the', 'with', 'then', 'there', 'implement', 'implementation', 'implemented', 'refactor',
  'refactoring', 'regression', 'register', 'regular', 'testing', 'tester',
  ...Array.from({ length: 3000 }, (_, i) => `filler${String.fromCharCode(97 + (i % 26))}${i}`.replace(/\d/g, 'x')),
  'pending', 'pendulum',
];

describe('extractDictionaryToken', () => {
  it('takes a plain word at a token boundary', () => {
    expect(extractDictionaryToken('please refact')).toBe('refact');
    expect(extractDictionaryToken('(refact')).toBe('refact');
    expect(extractDictionaryToken('Refact')).toBe('Refact');
  });
  it('ignores paths, identifiers, mentions and short words', () => {
    expect(extractDictionaryToken('src/refact')).toBe('');
    expect(extractDictionaryToken('foo_refact')).toBe('');
    expect(extractDictionaryToken('@refact')).toBe('');
    expect(extractDictionaryToken('/refact')).toBe('');
    expect(extractDictionaryToken('myRefact')).toBe('');
    expect(extractDictionaryToken('re')).toBe('');
    expect(extractDictionaryToken('refact ')).toBe('');
  });
});

describe('matchDictionaryWord', () => {
  const dict = buildWordDictionary(WORDS);
  it('completes the winning word, not its longer forms', () => {
    expect(matchDictionaryWord('refact', dict)).toBe('refactor');
    expect(matchDictionaryWord('implem', dict)).toBe('implement');
  });
  it('stays quiet when two unrelated words are close in rank', () => {
    expect(matchDictionaryWord('regu', dict)).toBe('regular');
    expect(matchDictionaryWord('reg', dict)).toBeNull();
  });
  it('does not extend a word that is already complete and common', () => {
    expect(matchDictionaryWord('the', dict)).toBeNull();
    expect(matchDictionaryWord('with', dict)).toBeNull();
  });
  it('returns null for unknown prefixes and short tokens', () => {
    expect(matchDictionaryWord('zzzq', dict)).toBeNull();
    expect(matchDictionaryWord('im', dict)).toBeNull();
    expect(matchDictionaryWord('refact', null)).toBeNull();
  });
  it('ranks words the user has typed before ahead of generic ones', () => {
    const personal = countPersonalWords([
      'fix the pendulum swing',
      'check pendulum again',
      'src/Pendant.ts and snake_case_word',
    ]);
    expect(personal.get('pendulum')).toBe(2);
    expect(personal.has('pendant')).toBe(false);
    expect(personal.has('word')).toBe(false);
    const withPersonal = buildWordDictionary(WORDS, personal);
    expect(matchDictionaryWord('pend', buildWordDictionary(WORDS))).toBeNull();
    expect(matchDictionaryWord('pend', withPersonal)).toBe('pendulum');
  });
  it('reuses the cached base dictionary without mutating it when personal overrides are applied', () => {
    const base1 = buildWordDictionary(WORDS);
    const base2 = buildWordDictionary(WORDS, new Map([['pendulum', 1]])); // below MIN_PERSONAL_WORD_COUNT
    expect(base2).toBe(base1);

    const personal = countPersonalWords([
      'use pendulum and customwordx',
      'repeat pendulum and customwordx',
    ]);
    const withPersonal = buildWordDictionary(WORDS, personal);
    expect(withPersonal).not.toBe(base1);
    expect(withPersonal.size).toBe(base1.size + 1);
    expect(matchDictionaryWord('pend', withPersonal)).toBe('pendulum');
    expect(matchDictionaryWord('cust', withPersonal)).toBe('customwordx');
    // Cached base remains untouched for other tabs/scopes.
    expect(matchDictionaryWord('pend', base1)).toBeNull();
    expect(matchDictionaryWord('cust', base1)).toBeNull();
  });
  it('looks up well inside one frame on a 40k-word list', () => {
    const big = buildWordDictionary(
      Array.from({ length: 40000 }, (_, i) => `ab${i.toString(36).padStart(5, 'q')}`),
    );
    const start = performance.now();
    for (let i = 0; i < 200; i += 1) matchDictionaryWord('abqq', big);
    expect((performance.now() - start) / 200).toBeLessThan(5);
  });
});

describe('resolveInlineCompletion with the dictionary', () => {
  const dictionary = buildWordDictionary(WORDS);
  it('offers the remainder with source "dictionary" and keeps the typed casing', () => {
    const c = resolveInlineCompletion('please Refact', null, [], null, { wordDictionary: dictionary });
    expect(c?.source).toBe('dictionary');
    expect(c?.remainder).toBe('or');
    expect(c?.fullText).toBe('please Refactor');
  });
  it('lets project vocabulary beat the dictionary', () => {
    const vocabulary = buildCompletionVocabulary({ projectFiles: ['src/RefactorPlan.ts'] });
    const c = resolveInlineCompletion('look at Refact', null, [], null, {
      vocabulary,
      wordDictionary: dictionary,
    });
    expect(c?.source).toBe('vocabulary');
  });
  it('lets a whole history entry beat the dictionary', () => {
    const c = resolveInlineCompletion('refact', null, ['refactor the prompt box'], null, {
      wordDictionary: dictionary,
    });
    expect(c?.source).toBe('history');
  });
  it('is silent without a dictionary and after a space', () => {
    expect(resolveInlineCompletion('refact', null, [], null, {})).toBeNull();
    expect(
      resolveInlineCompletion('refact ', null, [], null, { wordDictionary: dictionary }),
    ).toBeNull();
  });
});
