/**
 * PA-243: Pure vocabulary construction and mid-word token matching for
 * zero-network prompt box completion.
 *
 * Vocabulary sources (all loaded with the session/project, never per keystroke):
 * - Project file paths and basenames (e.g. `@` mention list & project files)
 * - File paths and symbols from tool calls in the current session's transcript
 * - Git branch names, Jira issue keys, and slash command names
 */

import type { SlashCommandInfo } from '@pocketagent/protocol';
import type { TranscriptItem } from './transcript.js';

/** Minimum characters in the current token before offering mid-word completion. */
export const MIN_VOCAB_PREFIX_CHARS = 3;

export type VocabularyKind =
  | 'session_file'
  | 'project_file'
  | 'symbol'
  | 'jira_key'
  | 'branch'
  | 'command';

export interface VocabularyEntry {
  value: string;
  lower: string;
  kind: VocabularyKind;
  /** Higher priority wins on ties. */
  priority: number;
}

export interface CompletionVocabulary {
  readonly entries: readonly VocabularyEntry[];
  /** Indexed by the first 2 lowercase chars for sub-microsecond keystroke lookup. */
  readonly byPrefix2: ReadonlyMap<string, readonly VocabularyEntry[]>;
}

export interface VocabularySources {
  /** Project / workspace relative file paths (e.g. `@` mention files and repo files). */
  projectFiles?: readonly string[];
  /** Files touched in the current session transcript (higher priority than project files). */
  sessionFiles?: readonly string[];
  /** Code symbols extracted from tool calls in the current session transcript. */
  symbols?: readonly string[];
  /** Git branch names (repo branches + branches mentioned in transcript/history). */
  branches?: readonly string[];
  /** Jira issue keys (e.g. `PA-243`). */
  jiraKeys?: readonly string[];
  /** Slash commands available in this prompt box. */
  commands?: readonly SlashCommandInfo[];
}

export interface ExtractedTranscriptVocabulary {
  files: string[];
  symbols: string[];
  jiraKeys: string[];
  branches: string[];
}

/**
 * Common lowercase English stopwords that should NOT be hijacked into
 * coincidental filename completions (e.g. typing `"fix the"` must not suggest
 * `"me.ts"` just because `theme.ts` exists). Capitalized tokens (e.g. `"The"`
 * matching `ThemeProvider.tsx`) bypass this guard.
 */
const COMMON_ENGLISH_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'are',
  'but',
  'not',
  'you',
  'all',
  'can',
  'had',
  'her',
  'was',
  'one',
  'our',
  'out',
  'has',
  'his',
  'how',
  'its',
  'may',
  'new',
  'now',
  'old',
  'see',
  'two',
  'way',
  'who',
  'did',
  'get',
  'let',
  'put',
  'say',
  'she',
  'too',
  'use',
  'with',
  'this',
  'that',
  'from',
  'have',
  'they',
  'will',
  'what',
  'when',
  'make',
  'like',
  'just',
  'into',
  'over',
  'such',
  'only',
  'come',
  'than',
  'then',
  'them',
  'some',
  'also',
  'more',
  'very',
  'your',
  'been',
  'were',
  'does',
  'done',
  'here',
  'there',
  'where',
  'which',
  'about',
  'after',
  'before',
  'could',
  'would',
  'should',
  'please',
]);

const JIRA_KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g;
const BRANCH_JIRA_RE = /(?:^|[/\-_])([a-z]{2,10}-\d{1,6})(?:$|[/\-_])/gi;
const PREFIXED_BRANCH_RE =
  /\b((?:epic|feat|feature|fix|bugfix|hotfix|chore|docs|refactor|release|ci|test)\/[A-Za-z0-9._/-]{2,60})\b/g;
const GIT_BRANCH_CMD_RE =
  /\bgit\s+(?:checkout(?:\s+-b)?|switch(?:\s+-c)?|merge|rebase|branch\s+-[dDmM])\s+([A-Za-z0-9._/-]{2,80})/g;
const DECLARATION_SYMBOL_RE =
  /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum|def|fn|struct|trait|impl)\s+([A-Za-z_$][A-Za-z0-9_$]{3,64})\b/g;
const IDENTIFIER_SYMBOL_RE = /\b([A-Za-z_$][A-Za-z0-9_$]{3,64})\b/g;
const TRAILING_TOKEN_RE = /([^\s()[\]{}'"`,;<>]+)$/;

const TOOL_PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file', 'TargetFile', 'Path'] as const;
const TOOL_TEXT_KEYS = ['pattern', 'query', 'symbol', 'old_string', 'new_string', 'content', 'command'] as const;

const MAX_TOOL_ITEMS_SCANNED = 60;
const MAX_TEXT_ITEMS_SCANNED = 40;
const MAX_CHARS_PER_TOOL_FIELD = 4000;
const MAX_EXTRACTED_SYMBOLS = 400;

const PRIORITY_SESSION_BASENAME = 60;
const PRIORITY_JIRA_KEY = 55;
const PRIORITY_BRANCH = 52;
const PRIORITY_COMMAND = 50;
const PRIORITY_SYMBOL = 45;
const PRIORITY_PROJECT_BASENAME = 40;
const PRIORITY_SESSION_PATH = 35;
const PRIORITY_COMMAND_TERMINAL_ONLY = 30;
const PRIORITY_PROJECT_PATH = 25;

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function normalizeRelativeFilePath(filePath: string, cwd?: string | null): string {
  const clean = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return '';
  if (cwd) {
    const cleanCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanCwd && clean.startsWith(`${cleanCwd}/`)) {
      return clean.slice(cleanCwd.length + 1);
    }
  }
  return clean;
}

function isInterestingSymbol(token: string): boolean {
  if (token.length < 4 || token.length > 64) return false;
  // Require camelCase, PascalCase, or snake_case shape so ordinary prose words
  // in tool output never pollute the code symbol vocabulary.
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasUnderscore = token.includes('_');
  if (hasUnderscore && /[A-Za-z]/.test(token)) return true;
  if (hasLower && hasUpper) {
    // Exclude plain capitalized English words like "Error" or "Please" unless
    // they have an internal uppercase (PascalCase/camelCase like PromptBox or resolveInline).
    return /[a-z][A-Z]/.test(token) || /[A-Z]{2,}[a-z]/.test(token);
  }
  return false;
}

/** Extracts standard uppercase Jira issue keys (e.g. `PA-243`) from free text. */
export function extractJiraKeys(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  JIRA_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JIRA_KEY_RE.exec(text)) !== null) {
    const key = match[1]!;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** Extracts Jira keys embedded in git branch names (e.g. `epic/pa-241` -> `PA-241`). */
export function extractJiraKeysFromBranch(branch: string): string[] {
  if (!branch) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  BRANCH_JIRA_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BRANCH_JIRA_RE.exec(branch)) !== null) {
    const key = match[1]!.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** Extracts git branch names from commands or prefixed branch tokens in text. */
export function extractBranchNames(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  GIT_BRANCH_CMD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GIT_BRANCH_CMD_RE.exec(text)) !== null) {
    const branch = match[1]!;
    if (!branch.startsWith('-') && !seen.has(branch)) {
      seen.add(branch);
      out.push(branch);
    }
  }

  PREFIXED_BRANCH_RE.lastIndex = 0;
  while ((match = PREFIXED_BRANCH_RE.exec(text)) !== null) {
    const branch = match[1]!;
    if (!seen.has(branch)) {
      seen.add(branch);
      out.push(branch);
    }
  }

  return out;
}

/** Extracts code symbols (declarations, camelCase/PascalCase/snake_case identifiers) from text. */
export function extractSymbolsFromText(text: string, limit = 120): string[] {
  if (!text || limit <= 0) return [];
  const slice = text.length > MAX_CHARS_PER_TOOL_FIELD ? text.slice(0, MAX_CHARS_PER_TOOL_FIELD) : text;
  const seen = new Set<string>();
  const out: string[] = [];

  DECLARATION_SYMBOL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DECLARATION_SYMBOL_RE.exec(slice)) !== null) {
    const sym = match[1]!;
    if (!seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
      if (out.length >= limit) return out;
    }
  }

  IDENTIFIER_SYMBOL_RE.lastIndex = 0;
  while ((match = IDENTIFIER_SYMBOL_RE.exec(slice)) !== null) {
    const sym = match[1]!;
    if (!seen.has(sym) && isInterestingSymbol(sym)) {
      seen.add(sym);
      out.push(sym);
      if (out.length >= limit) return out;
    }
  }

  return out;
}

/**
 * Extracts file paths, code symbols, Jira issue keys, and branch names from the
 * current session's transcript (tool calls + messages). Pure and bounded so it
 * stays well under a millisecond when memoized on transcript updates.
 */
export function extractTranscriptVocabulary(
  items: readonly TranscriptItem[],
  transcriptFiles: readonly string[] = [],
  cwd?: string | null,
): ExtractedTranscriptVocabulary {
  const fileSet = new Set<string>();
  const symbolSet = new Set<string>();
  const jiraSet = new Set<string>();
  const branchSet = new Set<string>();

  const addFile = (raw: string): void => {
    const rel = normalizeRelativeFilePath(raw, cwd);
    if (rel) fileSet.add(rel);
  };

  const addJira = (text: string): void => {
    for (const key of extractJiraKeys(text)) jiraSet.add(key);
  };

  const addBranches = (text: string): void => {
    for (const branch of extractBranchNames(text)) {
      branchSet.add(branch);
      for (const key of extractJiraKeysFromBranch(branch)) jiraSet.add(key);
    }
  };

  for (const file of transcriptFiles) {
    addFile(file);
  }

  // Walk newest-first so the most recent tool calls and symbols win if caps are hit.
  let toolCount = 0;
  let textCount = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;

    if (item.type === 'tool') {
      if (toolCount >= MAX_TOOL_ITEMS_SCANNED) continue;
      toolCount += 1;

      if (item.filePath) addFile(item.filePath);
      if (item.summary) {
        addJira(item.summary);
        addBranches(item.summary);
      }

      for (const key of TOOL_PATH_KEYS) {
        const val = item.input[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          addFile(val);
        }
      }

      for (const key of TOOL_TEXT_KEYS) {
        const val = item.input[key];
        if (typeof val !== 'string' || val.length === 0) continue;
        addJira(val);
        addBranches(val);
        if (symbolSet.size < MAX_EXTRACTED_SYMBOLS) {
          for (const sym of extractSymbolsFromText(val, MAX_EXTRACTED_SYMBOLS - symbolSet.size)) {
            symbolSet.add(sym);
          }
        }
      }

      if (item.result && item.result.length > 0) {
        addJira(item.result.slice(0, MAX_CHARS_PER_TOOL_FIELD));
        addBranches(item.result.slice(0, MAX_CHARS_PER_TOOL_FIELD));
        if (symbolSet.size < MAX_EXTRACTED_SYMBOLS) {
          for (const sym of extractSymbolsFromText(
            item.result,
            Math.min(80, MAX_EXTRACTED_SYMBOLS - symbolSet.size),
          )) {
            symbolSet.add(sym);
          }
        }
      }
    } else if (item.type === 'text') {
      if (textCount >= MAX_TEXT_ITEMS_SCANNED) continue;
      textCount += 1;
      const sample = item.text.length > MAX_CHARS_PER_TOOL_FIELD ? item.text.slice(0, MAX_CHARS_PER_TOOL_FIELD) : item.text;
      addJira(sample);
      addBranches(sample);
    }
  }

  return {
    files: Array.from(fileSet),
    symbols: Array.from(symbolSet),
    jiraKeys: Array.from(jiraSet),
    branches: Array.from(branchSet),
  };
}

/**
 * Builds an indexed vocabulary for fast mid-word token completion.
 */
export function buildCompletionVocabulary(sources: VocabularySources): CompletionVocabulary {
  const bestByValue = new Map<string, VocabularyEntry>();

  const add = (rawValue: string, kind: VocabularyKind, priority: number): void => {
    const value = rawValue.trim();
    if (value.length < MIN_VOCAB_PREFIX_CHARS + 1) return;
    const existing = bestByValue.get(value);
    if (existing !== undefined && existing.priority >= priority) return;
    bestByValue.set(value, {
      value,
      lower: value.toLowerCase(),
      kind,
      priority,
    });
  };

  if (sources.sessionFiles) {
    for (const raw of sources.sessionFiles) {
      const normalized = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!normalized) continue;
      const base = basenameOf(normalized);
      if (base) add(base, 'session_file', PRIORITY_SESSION_BASENAME);
      if (normalized.includes('/')) {
        add(normalized, 'session_file', PRIORITY_SESSION_PATH);
      }
    }
  }

  if (sources.projectFiles) {
    for (const raw of sources.projectFiles) {
      const normalized = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!normalized) continue;
      const base = basenameOf(normalized);
      if (base) add(base, 'project_file', PRIORITY_PROJECT_BASENAME);
      if (normalized.includes('/')) {
        add(normalized, 'project_file', PRIORITY_PROJECT_PATH);
      }
    }
  }

  if (sources.symbols) {
    for (const sym of sources.symbols) {
      add(sym, 'symbol', PRIORITY_SYMBOL);
    }
  }

  if (sources.jiraKeys) {
    for (const key of sources.jiraKeys) {
      add(key, 'jira_key', PRIORITY_JIRA_KEY);
    }
  }

  if (sources.branches) {
    for (const branch of sources.branches) {
      add(branch, 'branch', PRIORITY_BRANCH);
      for (const key of extractJiraKeysFromBranch(branch)) {
        // Explicit Jira keys (from title/transcript/history) outrank keys
        // inferred only from a branch name (e.g. working on PA-243 inside epic/pa-241).
        add(key, 'jira_key', PRIORITY_JIRA_KEY - 1);
      }
    }
  }

  if (sources.commands) {
    for (const cmd of sources.commands) {
      const prio =
        cmd.availability === 'terminal-only' ? PRIORITY_COMMAND_TERMINAL_ONLY : PRIORITY_COMMAND;
      add(`/${cmd.name}`, 'command', prio);
      for (const alias of cmd.aliases) {
        add(`/${alias}`, 'command', prio - 1);
      }
    }
  }

  const entries = Array.from(bestByValue.values());
  const byPrefix2 = new Map<string, VocabularyEntry[]>();
  for (const entry of entries) {
    const key = entry.lower.slice(0, 2);
    let bucket = byPrefix2.get(key);
    if (bucket === undefined) {
      bucket = [];
      byPrefix2.set(key, bucket);
    }
    bucket.push(entry);
  }

  return { entries, byPrefix2 };
}

/**
 * Extracts the current token immediately before the end of `text`, or `''`
 * when `text` is empty or ends with whitespace/delimiter.
 */
export function extractTrailingToken(text: string): string {
  if (!text) return '';
  const last = text.charCodeAt(text.length - 1);
  if (last === 32 || last === 9 || last === 10 || last === 13) return '';
  return TRAILING_TOKEN_RE.exec(text)?.[1] ?? '';
}

/**
 * Matches a mid-word `token` against the indexed vocabulary.
 *
 * Ranking order:
 * 1. Exact-case prefix match ahead of case-insensitive match
 * 2. Higher priority tier (session files > Jira keys > branches > commands > symbols > project files)
 * 3. Shorter completion (e.g. `PromptBox.tsx` ahead of `PromptBox.test.tsx`)
 * 4. Lexicographical tie-break for determinism
 */
export function matchVocabularyToken(
  token: string,
  vocabulary: CompletionVocabulary | null | undefined,
): VocabularyEntry | null {
  if (!vocabulary || !token || token.length < MIN_VOCAB_PREFIX_CHARS) return null;
  if (token.startsWith('@')) return null;

  const lower = token.toLowerCase();
  if (token === lower && COMMON_ENGLISH_STOPWORDS.has(lower)) {
    return null;
  }

  const bucket = vocabulary.byPrefix2.get(lower.slice(0, 2));
  if (!bucket || bucket.length === 0) return null;

  const tokenLen = token.length;
  let best: VocabularyEntry | null = null;
  let bestExactCase = false;

  for (let i = 0; i < bucket.length; i += 1) {
    const entry = bucket[i]!;
    if (entry.value.length <= tokenLen || !entry.lower.startsWith(lower)) {
      continue;
    }
    const exactCase = entry.value.startsWith(token);
    if (best === null) {
      best = entry;
      bestExactCase = exactCase;
      continue;
    }
    if (exactCase !== bestExactCase) {
      if (exactCase) {
        best = entry;
        bestExactCase = true;
      }
      continue;
    }
    if (entry.priority !== best.priority) {
      if (entry.priority > best.priority) {
        best = entry;
        bestExactCase = exactCase;
      }
      continue;
    }
    if (entry.value.length !== best.value.length) {
      if (entry.value.length < best.value.length) {
        best = entry;
        bestExactCase = exactCase;
      }
      continue;
    }
    if (entry.value < best.value) {
      best = entry;
      bestExactCase = exactCase;
    }
  }

  return best;
}
