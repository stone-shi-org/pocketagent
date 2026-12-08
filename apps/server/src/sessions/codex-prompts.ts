import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * PA-234: Discovery and server-side argument expansion for Codex CLI custom
 * prompts stored in `<codexHome>/prompts/*.md` (typically `~/.codex/prompts`).
 *
 * Matches Codex CLI's custom prompt conventions:
 * - Only direct `*.md` files inside the prompts directory are loaded.
 * - Optional leading YAML frontmatter (`---` ... `---`) may provide
 *   `description` and `argument-hint`.
 * - Single-pass placeholder substitution:
 *   - `$$` -> literal `$`
 *   - `$ARGUMENTS` -> raw trimmed argument string
 *   - `$1`..`$9` -> 1-based positional arguments (shell-like single/double
 *     quoted tokenization); missing positions expand to `''`
 *   - `$UPPER_NAME` (excluding `$ARGUMENTS`) -> named arguments supplied as
 *     `NAME=value` or `NAME="quoted value"`; missing named arguments fail
 *     with a clear usage error rather than sending an unexpanded template.
 * - If a template contains no placeholders at all and trailing arguments were
 *   passed, those arguments are appended after a blank line.
 */

const MAX_PROMPT_FILE_BYTES = 256 * 1024;
const NAMED_PLACEHOLDER_RE = /\$([A-Z][A-Z0-9_]*)\b/g;
const SINGLE_PASS_TOKEN_RE = /\$\$|\$ARGUMENTS\b|\$([1-9])|\$([A-Z][A-Z0-9_]*)\b/g;

export interface CodexCustomPrompt {
  /** Filename stem without `.md` (e.g. `draft-pr`). */
  readonly stem: string;
  /** Canonical Codex slash command name (`prompts:<stem>`). */
  readonly commandName: string;
  /** Description from frontmatter (or fallback). */
  readonly description: string;
  /** Argument hint from frontmatter (`argument-hint`), or `''`. */
  readonly argumentHint: string;
  /** Prompt markdown body with frontmatter stripped. */
  readonly body: string;
  /** Distinct named placeholder keys referenced in `body` (e.g. `['FILE', 'BRANCH']`). */
  readonly namedPlaceholders: readonly string[];
  /** True when `body` references `$1`..`$9` or `$ARGUMENTS`. */
  readonly hasPositionalPlaceholders: boolean;
}

export type CodexPromptExpandResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      return first === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner;
    }
  }
  return trimmed;
}

/**
 * Strip optional leading `---` YAML frontmatter and extract `description` and
 * `argument-hint` (if present).
 */
function parseFrontmatter(raw: string): {
  description: string;
  argumentHint: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { description: '', argumentHint: '', body: normalized.trim() };
  }
  const closingIdx = normalized.indexOf('\n---', 3);
  if (closingIdx === -1) {
    return { description: '', argumentHint: '', body: normalized.trim() };
  }
  const afterClose = closingIdx + 4;
  if (afterClose < normalized.length && normalized[afterClose] !== '\n') {
    return { description: '', argumentHint: '', body: normalized.trim() };
  }

  const header = normalized.slice(4, closingIdx);
  const body = normalized.slice(afterClose).trim();
  let description = '';
  let argumentHint = '';

  for (const line of header.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = unquoteYamlScalar(line.slice(colonIdx + 1));
    if (key === 'description') description = val;
    else if (key === 'argument-hint' || key === 'argument_hint') argumentHint = val;
  }

  return { description, argumentHint, body };
}

function collectPlaceholders(body: string): {
  namedPlaceholders: string[];
  hasPositionalPlaceholders: boolean;
} {
  // Mask `$$` escapes first so `$$FOO` or `$$1` is not mistaken for a placeholder.
  const unescaped = body.replace(/\$\$/g, '');
  const namedSet = new Set<string>();
  for (const match of unescaped.matchAll(NAMED_PLACEHOLDER_RE)) {
    const key = match[1];
    if (key && key !== 'ARGUMENTS') namedSet.add(key);
  }
  const hasPositionalPlaceholders =
    /\$ARGUMENTS\b/.test(unescaped) || /\$[1-9]/.test(unescaped);
  return {
    namedPlaceholders: [...namedSet],
    hasPositionalPlaceholders,
  };
}

/**
 * Parse a single `<stem>.md` file from `<codexHome>/prompts/`.
 * Returns `null` for non-`.md` filenames, invalid stems, or empty bodies.
 */
export function parseCodexPromptFile(raw: string, fileName: string): CodexCustomPrompt | null {
  if (!fileName.toLowerCase().endsWith('.md')) return null;
  const stem = fileName.slice(0, -3).trim();
  if (!stem || !/^[A-Za-z0-9_.-]+$/.test(stem)) return null;

  const { description, argumentHint, body } = parseFrontmatter(raw);
  if (!body) return null;

  const { namedPlaceholders, hasPositionalPlaceholders } = collectPlaceholders(body);
  const derivedHint =
    argumentHint ||
    (namedPlaceholders.length > 0
      ? namedPlaceholders.map((k) => `${k}=<value>`).join(' ')
      : hasPositionalPlaceholders
        ? '[arguments]'
        : '');

  return {
    stem,
    commandName: `prompts:${stem}`,
    description: description || `Custom prompt (${fileName})`,
    argumentHint: derivedHint,
    body,
    namedPlaceholders,
    hasPositionalPlaceholders,
  };
}

/**
 * Discover direct `*.md` custom prompts inside `promptsDir`, sorted by stem.
 * Returns `[]` cleanly when the directory does not exist or cannot be read.
 */
export async function loadCodexCustomPrompts(promptsDir: string): Promise<CodexCustomPrompt[]> {
  let entries;
  try {
    entries = await fs.readdir(promptsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const prompts: CodexCustomPrompt[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    const fullPath = path.join(promptsDir, entry.name);
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PROMPT_FILE_BYTES) continue;
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsed = parseCodexPromptFile(raw, entry.name);
      if (parsed) prompts.push(parsed);
    } catch {
      // Skip unreadable or vanished files without disrupting session startup.
    }
  }

  prompts.sort((a, b) => a.stem.toLowerCase().localeCompare(b.stem.toLowerCase()));
  return prompts;
}

/**
 * Shell-like argument tokenizer matching Codex custom prompt parsing:
 * splits on whitespace while preserving single-quoted and double-quoted spans
 * (supporting `\"` and `\\` inside double quotes).
 */
export function tokenizeCodexPromptArgs(
  rawArgs: string,
): { readonly ok: true; readonly tokens: string[] } | { readonly ok: false; readonly error: string } {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < rawArgs.length) {
        const next = rawArgs[i + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < rawArgs.length && /\s|"|'/.test(rawArgs[i + 1]!)) {
      current += rawArgs[i + 1]!;
      inToken = true;
      i++;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, error: `Unclosed ${quote} quote in arguments.` };
  }
  if (inToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

/**
 * Expand a Codex custom prompt template against `rawArgs` in a single pass
 * (so substituted values containing `$1` or `$ARGUMENTS` are never re-expanded).
 */
export function expandCodexCustomPrompt(
  prompt: CodexCustomPrompt,
  rawArgs: string,
): CodexPromptExpandResult {
  const trimmedArgs = rawArgs.trim();
  const tokenized = tokenizeCodexPromptArgs(trimmedArgs);
  if (!tokenized.ok) {
    return { ok: false, error: `/${prompt.commandName}: ${tokenized.error}` };
  }

  const tokens = tokenized.tokens;
  const namedValues = new Map<string, string>();
  const positionalTokens: string[] = [];

  if (prompt.namedPlaceholders.length > 0) {
    const expectedNamed = new Set(prompt.namedPlaceholders);
    for (const token of tokens) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 0) {
        const key = token.slice(0, eqIdx);
        if (expectedNamed.has(key)) {
          namedValues.set(key, token.slice(eqIdx + 1));
          continue;
        }
      }
      positionalTokens.push(token);
    }

    const missing = prompt.namedPlaceholders.filter((k) => !namedValues.has(k));
    if (missing.length > 0) {
      const usage = prompt.namedPlaceholders.map((k) => `${k}=<value>`).join(' ');
      return {
        ok: false,
        error: `Missing required argument${missing.length === 1 ? '' : 's'} (${missing.map((k) => `$${k}`).join(', ')}). Usage: /${prompt.commandName} ${usage}`,
      };
    }
  } else {
    positionalTokens.push(...tokens);
  }

  const hasAnyPlaceholder =
    prompt.namedPlaceholders.length > 0 || prompt.hasPositionalPlaceholders;

  const expanded = prompt.body.replace(
    SINGLE_PASS_TOKEN_RE,
    (match, digit: string | undefined, namedKey: string | undefined) => {
      if (match === '$$') return '$';
      if (match === '$ARGUMENTS') return trimmedArgs;
      if (digit !== undefined) {
        const idx = Number.parseInt(digit, 10) - 1;
        return positionalTokens[idx] ?? '';
      }
      if (namedKey !== undefined) {
        return namedValues.has(namedKey) ? namedValues.get(namedKey)! : match;
      }
      return match;
    },
  );

  if (!hasAnyPlaceholder && trimmedArgs.length > 0) {
    return { ok: true, text: `${expanded}\n\n${trimmedArgs}` };
  }
  return { ok: true, text: expanded };
}
