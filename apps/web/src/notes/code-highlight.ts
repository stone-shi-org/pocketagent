/**
 * Lightweight, zero-dependency syntax highlighter for fenced code blocks in
 * Notes (Read mode HTML, Live Preview block widgets, and active Live Preview
 * code lines).
 *
 * Designed as a single-pass O(n) scanner so it never backtracks catastrophically
 * on large or malformed snippets, never injects unsafe HTML, and preserves the
 * exact input string byte-for-byte across token ranges (`from`..`to`).
 */

export type CodeTokenKind =
  | 'plain'
  | 'comment'
  | 'keyword'
  | 'string'
  | 'number'
  | 'type'
  | 'function'
  | 'constant'
  | 'property'
  | 'operator'
  | 'punctuation'
  | 'variable'
  | 'tag'
  | 'attr'
  | 'meta'
  | 'addition'
  | 'deletion';

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

export type CodeLanguageFamily =
  | 'js'
  | 'python'
  | 'shell'
  | 'json'
  | 'yaml'
  | 'go'
  | 'rust'
  | 'jvm'
  | 'c'
  | 'sql'
  | 'markup'
  | 'css'
  | 'diff'
  | 'ini'
  | 'dockerfile'
  | 'scripting'
  | 'generic';

const PLAIN_LANGS = new Set(['', 'text', 'txt', 'plaintext', 'plain', 'none', 'raw']);

const LANG_ALIASES: Readonly<Record<string, CodeLanguageFamily>> = {
  js: 'js',
  javascript: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'js',
  typescript: 'js',
  tsx: 'js',
  mts: 'js',
  cts: 'js',
  py: 'python',
  python: 'python',
  py3: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shell: 'shell',
  console: 'shell',
  fish: 'shell',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  go: 'go',
  golang: 'go',
  rs: 'rust',
  rust: 'rust',
  java: 'jvm',
  kt: 'jvm',
  kotlin: 'jvm',
  scala: 'jvm',
  cs: 'jvm',
  csharp: 'jvm',
  swift: 'jvm',
  dart: 'jvm',
  c: 'c',
  h: 'c',
  cpp: 'c',
  'c++': 'c',
  cc: 'c',
  cxx: 'c',
  hpp: 'c',
  objc: 'c',
  zig: 'c',
  sql: 'sql',
  postgres: 'sql',
  postgresql: 'sql',
  psql: 'sql',
  sqlite: 'sql',
  mysql: 'sql',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  vue: 'markup',
  svelte: 'markup',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  diff: 'diff',
  patch: 'diff',
  toml: 'ini',
  ini: 'ini',
  env: 'ini',
  dotenv: 'ini',
  properties: 'ini',
  conf: 'ini',
  cfg: 'ini',
  dockerfile: 'dockerfile',
  docker: 'dockerfile',
  rb: 'scripting',
  ruby: 'scripting',
  php: 'scripting',
  lua: 'scripting',
  perl: 'scripting',
  pl: 'scripting',
  r: 'scripting',
};

/**
 * Resolves a fenced code info-string token (e.g. `ts`, `python`, `bash`) to a
 * highlighting grammar family, or `null` when plain unhighlighted text is
 * intended (`text`, `plaintext`, or omitted).
 */
export function normalizeCodeLanguage(rawLang: string | null | undefined): CodeLanguageFamily | null {
  const token = (rawLang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (PLAIN_LANGS.has(token)) return null;
  return LANG_ALIASES[token] ?? 'generic';
}

const KEYWORDS_BY_FAMILY: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
    'extends', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements',
    'import', 'in', 'infer', 'instanceof', 'interface', 'is', 'keyof', 'let',
    'namespace', 'new', 'of', 'override', 'package', 'private', 'protected',
    'public', 'readonly', 'return', 'satisfies', 'set', 'static', 'switch',
    'throw', 'try', 'type', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue',
    'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global',
    'if', 'import', 'in', 'is', 'lambda', 'match', 'nonlocal', 'not', 'or',
    'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
    'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
    'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
    'enum', 'extern', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match',
    'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static',
    'struct', 'super', 'trait', 'type', 'unsafe', 'use', 'where', 'while',
  ]),
  jvm: new Set([
    'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const',
    'continue', 'data', 'default', 'do', 'else', 'enum', 'extends', 'final',
    'finally', 'for', 'fun', 'guard', 'if', 'implements', 'import', 'in',
    'interface', 'internal', 'is', 'let', 'namespace', 'new', 'object', 'open',
    'operator', 'override', 'package', 'private', 'protected', 'protocol', 'public',
    'readonly', 'record', 'return', 'sealed', 'static', 'struct', 'switch',
    'synchronized', 'throw', 'throws', 'try', 'typealias', 'using', 'val', 'var',
    'virtual', 'void', 'when', 'where', 'while', 'yield',
  ]),
  c: new Set([
    'alignas', 'alignof', 'auto', 'break', 'case', 'catch', 'class', 'const',
    'constexpr', 'continue', 'default', 'delete', 'do', 'else', 'enum', 'explicit',
    'export', 'extern', 'for', 'friend', 'goto', 'if', 'inline', 'mutable',
    'namespace', 'new', 'noexcept', 'nullptr', 'operator', 'private', 'protected',
    'public', 'register', 'return', 'sizeof', 'static', 'static_assert', 'struct',
    'switch', 'template', 'this', 'throw', 'try', 'typedef', 'typename', 'union',
    'unsigned', 'using', 'virtual', 'volatile', 'while', 'fn', 'pub', 'var',
    'comptime', 'defer', 'errdefer',
  ]),
  scripting: new Set([
    'and', 'begin', 'break', 'case', 'class', 'def', 'do', 'echo', 'elif', 'else',
    'elsif', 'end', 'ensure', 'for', 'foreach', 'function', 'if', 'in', 'include',
    'local', 'module', 'namespace', 'new', 'next', 'not', 'or', 'private',
    'protected', 'public', 'require', 'rescue', 'return', 'static', 'then',
    'throw', 'try', 'unless', 'until', 'use', 'when', 'while', 'yield',
  ]),
  generic: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'def', 'default', 'do', 'else', 'end', 'enum', 'export', 'extends', 'finally',
    'fn', 'for', 'from', 'func', 'function', 'if', 'import', 'in', 'interface',
    'let', 'match', 'new', 'package', 'private', 'public', 'return', 'static',
    'struct', 'switch', 'throw', 'try', 'type', 'use', 'var', 'while', 'with',
  ]),
};

const CONSTANTS_BY_FAMILY: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'this', 'super']),
  python: new Set(['True', 'False', 'None', 'self', 'cls']),
  go: new Set(['true', 'false', 'nil', 'iota']),
  rust: new Set(['true', 'false', 'Some', 'None', 'Ok', 'Err']),
  jvm: new Set(['true', 'false', 'null', 'nil', 'this', 'super', 'self']),
  c: new Set(['true', 'false', 'NULL', 'nullptr', 'stdin', 'stdout', 'stderr']),
  scripting: new Set(['true', 'false', 'nil', 'null', 'TRUE', 'FALSE', 'NA', 'self']),
  generic: new Set(['true', 'false', 'null', 'nil', 'None', 'True', 'False']),
};

const BUILTIN_TYPES_BY_FAMILY: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    'any', 'bigint', 'boolean', 'never', 'number', 'object', 'string', 'symbol',
    'unknown', 'void', 'Array', 'Date', 'Error', 'Map', 'Promise', 'Record',
    'RegExp', 'Set', 'Readonly', 'Partial', 'Required', 'Pick', 'Omit',
  ]),
  python: new Set([
    'bool', 'bytes', 'dict', 'float', 'frozenset', 'int', 'list', 'object',
    'set', 'str', 'tuple', 'type', 'Any', 'Dict', 'List', 'Optional', 'Set',
    'Tuple', 'Union', 'Sequence', 'Mapping', 'Callable',
  ]),
  go: new Set([
    'any', 'bool', 'byte', 'comparable', 'complex64', 'complex128', 'error',
    'float32', 'float64', 'int', 'int8', 'int16', 'int32', 'int64', 'rune',
    'string', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
  ]),
  rust: new Set([
    'bool', 'char', 'f32', 'f64', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
    'str', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'Box', 'Option', 'Result',
    'String', 'Vec', 'HashMap', 'HashSet', 'Arc', 'Rc', 'Mutex',
  ]),
  jvm: new Set([
    'boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short',
    'string', 'decimal', 'bool', 'String', 'Int', 'Long', 'Double', 'Float',
    'Boolean', 'List', 'Map', 'Set', 'Object', 'Unit', 'Any', 'Nothing',
  ]),
  c: new Set([
    'bool', 'char', 'double', 'float', 'int', 'long', 'short', 'signed', 'void',
    'size_t', 'ssize_t', 'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t',
    'uint16_t', 'uint32_t', 'uint64_t', 'uintptr_t', 'u8', 'u16', 'u32', 'u64',
    'usize', 'i32', 'i64', 'f32', 'f64',
  ]),
};

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
  'case', 'esac', 'function', 'select', 'time', 'coproc', 'export', 'local',
  'readonly', 'declare', 'typeset', 'return', 'exit', 'break', 'continue',
  'shift', 'set', 'unset', 'source', 'eval', 'exec', 'trap', 'cd', 'echo',
  'printf', 'read', 'test', 'sudo', 'true', 'false',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL',
  'CROSS', 'ON', 'USING', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'EXISTS',
  'BETWEEN', 'LIKE', 'ILIKE', 'SIMILAR', 'TO', 'INSERT', 'INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX',
  'VIEW', 'TRIGGER', 'SCHEMA', 'DATABASE', 'IF', 'REPLACE', 'TEMP', 'TEMPORARY',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'CHECK', 'DEFAULT',
  'CONSTRAINT', 'CASCADE', 'RESTRICT', 'GROUP', 'BY', 'ORDER', 'ASC', 'DESC',
  'NULLS', 'FIRST', 'LAST', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'DISTINCT',
  'ALL', 'UNION', 'INTERSECT', 'EXCEPT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'WITH', 'RECURSIVE', 'RETURNING', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION',
  'EXPLAIN', 'ANALYZE', 'VACUUM', 'PRAGMA', 'ADD', 'COLUMN', 'RENAME', 'CAST',
  'OVER', 'PARTITION', 'WINDOW', 'ROWS', 'RANGE', 'UNBOUNDED', 'PRECEDING',
  'FOLLOWING', 'CURRENT', 'ROW',
]);

const SQL_CONSTANTS = new Set(['NULL', 'TRUE', 'FALSE']);

const DOCKERFILE_INSTRUCTIONS = new Set([
  'ADD', 'ARG', 'CMD', 'COPY', 'ENTRYPOINT', 'ENV', 'EXPOSE', 'FROM',
  'HEALTHCHECK', 'LABEL', 'MAINTAINER', 'ONBUILD', 'RUN', 'SHELL', 'STOPSIGNAL',
  'USER', 'VOLUME', 'WORKDIR', 'AS',
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

function isDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function pushToken(out: CodeToken[], kind: CodeTokenKind, code: string, from: number, to: number): void {
  if (to <= from) return;
  const prev = out[out.length - 1];
  if (prev && prev.kind === kind && prev.to === from) {
    out[out.length - 1] = {
      kind,
      from: prev.from,
      to,
      text: code.slice(prev.from, to),
    };
    return;
  }
  out.push({ kind, from, to, text: code.slice(from, to) });
}

function scanQuotedString(code: string, start: number, quote: string, multiline: boolean): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (!multiline && ch === '\n') {
      return i;
    }
    i++;
  }
  return code.length;
}

function scanTripleQuotedString(code: string, start: number, quote: string): number {
  const delim = quote.repeat(3);
  let i = start + 3;
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2;
      continue;
    }
    if (code.startsWith(delim, i)) {
      return i + 3;
    }
    i++;
  }
  return code.length;
}

function scanNumber(code: string, start: number): number {
  let i = start;
  if (code[i] === '0' && (code[i + 1] === 'x' || code[i + 1] === 'X')) {
    i += 2;
    while (i < code.length && (isHexDigit(code[i]) || code[i] === '_')) i++;
  } else if (code[i] === '0' && (code[i + 1] === 'b' || code[i + 1] === 'B' || code[i + 1] === 'o' || code[i + 1] === 'O')) {
    i += 2;
    while (i < code.length && (isDigit(code[i]) || code[i] === '_')) i++;
  } else {
    while (i < code.length && (isDigit(code[i]) || code[i] === '_')) i++;
    if (code[i] === '.' && isDigit(code[i + 1])) {
      i++;
      while (i < code.length && (isDigit(code[i]) || code[i] === '_')) i++;
    }
    if ((code[i] === 'e' || code[i] === 'E') && (isDigit(code[i + 1]) || ((code[i + 1] === '+' || code[i + 1] === '-') && isDigit(code[i + 2])))) {
      i++;
      if (code[i] === '+' || code[i] === '-') i++;
      while (i < code.length && (isDigit(code[i]) || code[i] === '_')) i++;
    }
  }
  // Optional numeric suffixes (`n`, `u64`, `f32`, `L`, etc.)
  while (i < code.length && /[a-zA-Z0-9_]/.test(code[i]!)) i++;
  return i;
}

function tokenizeDiff(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const nl = code.indexOf('\n', i);
    const lineEnd = nl === -1 ? code.length : nl;
    const line = code.slice(i, lineEnd);
    let kind: CodeTokenKind = 'plain';
    if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('+++') || line.startsWith('---')) {
      kind = 'meta';
    } else if (line.startsWith('+')) {
      kind = 'addition';
    } else if (line.startsWith('-')) {
      kind = 'deletion';
    }
    pushToken(out, kind, code, i, lineEnd);
    if (nl !== -1) {
      pushToken(out, 'plain', code, nl, nl + 1);
      i = nl + 1;
    } else {
      break;
    }
  }
  return out;
}

function tokenizeJson(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '"') {
      const end = scanQuotedString(code, i, '"', false);
      let look = end;
      while (look < code.length && (code[look] === ' ' || code[look] === '\t')) look++;
      const kind: CodeTokenKind = code[look] === ':' ? 'property' : 'string';
      pushToken(out, kind, code, i, end);
      i = end;
      continue;
    }
    if ((ch === '-' && isDigit(code[i + 1])) || isDigit(ch)) {
      const start = i;
      if (ch === '-') i++;
      const end = scanNumber(code, i);
      pushToken(out, 'number', code, start, end);
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < code.length && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);
      const kind: CodeTokenKind =
        word === 'true' || word === 'false' || word === 'null' ? 'constant' : 'plain';
      pushToken(out, kind, code, start, i);
      continue;
    }
    if ('{}[]:,'.includes(ch)) {
      pushToken(out, 'punctuation', code, i, i + 1);
      i++;
      continue;
    }
    pushToken(out, 'plain', code, i, i + 1);
    i++;
  }
  return out;
}

function tokenizeYaml(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const nl = code.indexOf('\n', i);
    const lineEnd = nl === -1 ? code.length : nl;
    let pos = i;

    // Leading whitespace
    while (pos < lineEnd && (code[pos] === ' ' || code[pos] === '\t')) pos++;
    if (pos > i) pushToken(out, 'plain', code, i, pos);

    const trimmed = code.slice(pos, lineEnd);
    if (trimmed === '---' || trimmed === '...') {
      pushToken(out, 'meta', code, pos, lineEnd);
    } else if (trimmed.startsWith('#')) {
      pushToken(out, 'comment', code, pos, lineEnd);
    } else {
      // Optional list bullet `- `
      if (code[pos] === '-' && (pos + 1 === lineEnd || code[pos + 1] === ' ')) {
        pushToken(out, 'punctuation', code, pos, pos + 1);
        pos++;
        while (pos < lineEnd && code[pos] === ' ') {
          pushToken(out, 'plain', code, pos, pos + 1);
          pos++;
        }
      }

      // Check for mapping `key:` before any comment/string
      const keyMatch = /^([A-Za-z0-9_.-]+|"[^"\n]*"|'[^'\n]*')(\s*:)(?=\s|$)/.exec(
        code.slice(pos, lineEnd),
      );
      if (keyMatch) {
        const keyLen = keyMatch[1]!.length;
        const colonPartLen = keyMatch[2]!.length;
        pushToken(out, 'property', code, pos, pos + keyLen);
        pos += keyLen;
        pushToken(out, 'punctuation', code, pos, pos + colonPartLen);
        pos += colonPartLen;
      }

      // Scan value portion of line
      while (pos < lineEnd) {
        const ch = code[pos]!;
        if (ch === '#' && (pos === i || code[pos - 1] === ' ' || code[pos - 1] === '\t')) {
          pushToken(out, 'comment', code, pos, lineEnd);
          pos = lineEnd;
          break;
        }
        if (ch === '"' || ch === "'") {
          const end = Math.min(lineEnd, scanQuotedString(code, pos, ch, false));
          pushToken(out, 'string', code, pos, end);
          pos = end;
          continue;
        }
        if ((ch === '&' || ch === '*' || ch === '!') && pos + 1 < lineEnd && !/\s/.test(code[pos + 1]!)) {
          const start = pos;
          pos++;
          while (pos < lineEnd && !/[\s,[\]{}]/.test(code[pos]!)) pos++;
          pushToken(out, 'meta', code, start, pos);
          continue;
        }
        if ((ch === '-' && isDigit(code[pos + 1])) || (isDigit(ch) && (pos === i || /[\s,[\]{}:]/.test(code[pos - 1]!)))) {
          const start = pos;
          if (ch === '-') pos++;
          const end = Math.min(lineEnd, scanNumber(code, pos));
          if (end === lineEnd || /[\s,[\]{}#]/.test(code[end]!)) {
            pushToken(out, 'number', code, start, end);
            pos = end;
            continue;
          }
          pos = start;
        }
        if (isIdentStart(ch) && (pos === i || /[\s,[\]{}:]/.test(code[pos - 1]!))) {
          const start = pos;
          while (pos < lineEnd && isIdentPart(code[pos]!)) pos++;
          const word = code.slice(start, pos);
          const lower = word.toLowerCase();
          const isConst =
            (lower === 'true' || lower === 'false' || lower === 'null' || lower === 'yes' || lower === 'no') &&
            (pos === lineEnd || /[\s,[\]{}#]/.test(code[pos]!));
          pushToken(out, isConst ? 'constant' : 'plain', code, start, pos);
          continue;
        }
        if ('[]{},'.includes(ch)) {
          pushToken(out, 'punctuation', code, pos, pos + 1);
          pos++;
          continue;
        }
        pushToken(out, 'plain', code, pos, pos + 1);
        pos++;
      }
    }

    if (nl !== -1) {
      pushToken(out, 'plain', code, nl, nl + 1);
      i = nl + 1;
    } else {
      break;
    }
  }
  return out;
}

function tokenizeMarkup(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code.startsWith('<!--', i)) {
      const close = code.indexOf('-->', i + 4);
      const end = close === -1 ? code.length : close + 3;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (code.startsWith('<!', i) || code.startsWith('<?', i)) {
      const close = code.indexOf('>', i + 2);
      const end = close === -1 ? code.length : close + 1;
      pushToken(out, 'meta', code, i, end);
      i = end;
      continue;
    }
    if (code[i] === '<' && (code[i + 1] === '/' || /[A-Za-z]/.test(code[i + 1] ?? ''))) {
      const isClose = code[i + 1] === '/';
      pushToken(out, 'punctuation', code, i, i + (isClose ? 2 : 1));
      i += isClose ? 2 : 1;

      // Tag name
      const tagStart = i;
      while (i < code.length && /[A-Za-z0-9_:-]/.test(code[i]!)) i++;
      pushToken(out, 'tag', code, tagStart, i);

      // Attributes until `>` or `/>`
      while (i < code.length) {
        const ch = code[i]!;
        if (ch === '/' && code[i + 1] === '>') {
          pushToken(out, 'punctuation', code, i, i + 2);
          i += 2;
          break;
        }
        if (ch === '>') {
          pushToken(out, 'punctuation', code, i, i + 1);
          i++;
          break;
        }
        if (ch === '"' || ch === "'") {
          const end = scanQuotedString(code, i, ch, true);
          pushToken(out, 'string', code, i, end);
          i = end;
          continue;
        }
        if (ch === '=') {
          pushToken(out, 'operator', code, i, i + 1);
          i++;
          continue;
        }
        if (/[A-Za-z0-9_:@.-]/.test(ch)) {
          const attrStart = i;
          while (i < code.length && /[A-Za-z0-9_:@.-]/.test(code[i]!)) i++;
          pushToken(out, 'attr', code, attrStart, i);
          continue;
        }
        pushToken(out, 'plain', code, i, i + 1);
        i++;
      }
      continue;
    }
    pushToken(out, 'plain', code, i, i + 1);
    i++;
  }
  return out;
}

function tokenizeCss(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  let braceDepth = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedString(code, i, ch, false);
      pushToken(out, 'string', code, i, end);
      i = end;
      continue;
    }
    if (ch === '@') {
      const start = i++;
      while (i < code.length && /[A-Za-z0-9_-]/.test(code[i]!)) i++;
      pushToken(out, 'keyword', code, start, i);
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      pushToken(out, 'punctuation', code, i, i + 1);
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      pushToken(out, 'punctuation', code, i, i + 1);
      i++;
      continue;
    }
    if (ch === '-' && code[i + 1] === '-') {
      const start = i;
      i += 2;
      while (i < code.length && /[A-Za-z0-9_-]/.test(code[i]!)) i++;
      pushToken(out, 'variable', code, start, i);
      continue;
    }
    if (ch === '#' && isHexDigit(code[i + 1])) {
      const start = i++;
      while (i < code.length && isHexDigit(code[i])) i++;
      pushToken(out, braceDepth > 0 ? 'number' : 'tag', code, start, i);
      continue;
    }
    if (isDigit(ch) || (ch === '.' && isDigit(code[i + 1]))) {
      const start = i;
      if (ch === '.') i++;
      while (i < code.length && (isDigit(code[i]) || code[i] === '.')) i++;
      while (i < code.length && /[a-zA-Z%]/.test(code[i]!)) i++;
      pushToken(out, 'number', code, start, i);
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      const start = i;
      while (i < code.length && /[A-Za-z0-9_-]/.test(code[i]!)) i++;
      let look = i;
      while (look < code.length && (code[look] === ' ' || code[look] === '\t')) look++;
      if (code[i] === '(') {
        pushToken(out, 'function', code, start, i);
      } else if (braceDepth > 0 && code[look] === ':' && code[look + 1] !== ':') {
        pushToken(out, 'property', code, start, i);
      } else if (braceDepth === 0) {
        pushToken(out, 'tag', code, start, i);
      } else {
        pushToken(out, 'plain', code, start, i);
      }
      continue;
    }
    if (':;,()'.includes(ch)) {
      pushToken(out, 'punctuation', code, i, i + 1);
      i++;
      continue;
    }
    pushToken(out, 'plain', code, i, i + 1);
    i++;
  }
  return out;
}

function tokenizeShell(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '#' && (i === 0 || /[\s;|&(]/.test(code[i - 1]!))) {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = scanQuotedString(code, i, ch, true);
      pushToken(out, 'string', code, i, end);
      i = end;
      continue;
    }
    if (ch === '$') {
      const start = i++;
      if (code[i] === '{') {
        const close = code.indexOf('}', i + 1);
        i = close === -1 ? code.length : close + 1;
      } else {
        while (i < code.length && /[A-Za-z0-9_?*@#!-]/.test(code[i]!)) i++;
      }
      pushToken(out, 'variable', code, start, i);
      continue;
    }
    if (ch === '-' && (i === 0 || /\s/.test(code[i - 1]!)) && /[A-Za-z0-9-]/.test(code[i + 1] ?? '')) {
      const start = i++;
      while (i < code.length && /[A-Za-z0-9_-]/.test(code[i]!)) i++;
      pushToken(out, 'attr', code, start, i);
      continue;
    }
    if (isDigit(ch) && (i === 0 || /[\s=:(,]/.test(code[i - 1]!))) {
      const start = i;
      const end = scanNumber(code, i);
      if (end === code.length || /[\s;|&)]/.test(code[end]!)) {
        pushToken(out, 'number', code, start, end);
        i = end;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < code.length && /[A-Za-z0-9_-]/.test(code[i]!)) i++;
      const word = code.slice(start, i);
      if (code[i] === '=') {
        pushToken(out, 'variable', code, start, i);
      } else if (SHELL_KEYWORDS.has(word) && (start === 0 || /[\s;|&(]/.test(code[start - 1]!))) {
        pushToken(out, 'keyword', code, start, i);
      } else {
        pushToken(out, 'plain', code, start, i);
      }
      continue;
    }
    if ('|&><;='.includes(ch)) {
      pushToken(out, 'operator', code, i, i + 1);
      i++;
      continue;
    }
    pushToken(out, 'plain', code, i, i + 1);
    i++;
  }
  return out;
}

function tokenizeSql(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === '-' && code[i + 1] === '-') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < code.length) {
        if (code[end] === "'" && code[end + 1] === "'") {
          end += 2;
          continue;
        }
        if (code[end] === "'") {
          end++;
          break;
        }
        end++;
      }
      pushToken(out, 'string', code, i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const end = scanQuotedString(code, i, ch, false);
      pushToken(out, 'property', code, i, end);
      i = end;
      continue;
    }
    if (isDigit(ch)) {
      const end = scanNumber(code, i);
      pushToken(out, 'number', code, i, end);
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < code.length && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);
      const upper = word.toUpperCase();
      if (SQL_CONSTANTS.has(upper)) {
        pushToken(out, 'constant', code, start, i);
      } else if (SQL_KEYWORDS.has(upper)) {
        pushToken(out, 'keyword', code, start, i);
      } else if (code[i] === '(') {
        pushToken(out, 'function', code, start, i);
      } else {
        pushToken(out, 'plain', code, start, i);
      }
      continue;
    }
    if ('=<>!+-*/|'.includes(ch)) {
      pushToken(out, 'operator', code, i, i + 1);
      i++;
      continue;
    }
    if ('(),.;'.includes(ch)) {
      pushToken(out, 'punctuation', code, i, i + 1);
      i++;
      continue;
    }
    pushToken(out, 'plain', code, i, i + 1);
    i++;
  }
  return out;
}

function tokenizeIni(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const nl = code.indexOf('\n', i);
    const lineEnd = nl === -1 ? code.length : nl;
    let pos = i;
    while (pos < lineEnd && (code[pos] === ' ' || code[pos] === '\t')) pos++;
    if (pos > i) pushToken(out, 'plain', code, i, pos);

    const ch = code[pos];
    if (ch === '#' || ch === ';') {
      pushToken(out, 'comment', code, pos, lineEnd);
    } else if (ch === '[') {
      pushToken(out, 'meta', code, pos, lineEnd);
    } else {
      const eq = code.indexOf('=', pos);
      if (eq !== -1 && eq < lineEnd) {
        pushToken(out, 'property', code, pos, eq);
        pushToken(out, 'operator', code, eq, eq + 1);
        pos = eq + 1;
      }
      while (pos < lineEnd) {
        const c = code[pos]!;
        if (c === '#' && (pos === i || code[pos - 1] === ' ' || code[pos - 1] === '\t')) {
          pushToken(out, 'comment', code, pos, lineEnd);
          break;
        }
        if (c === '"' || c === "'") {
          const end = Math.min(lineEnd, scanQuotedString(code, pos, c, false));
          pushToken(out, 'string', code, pos, end);
          pos = end;
          continue;
        }
        if (isDigit(c)) {
          const end = Math.min(lineEnd, scanNumber(code, pos));
          pushToken(out, 'number', code, pos, end);
          pos = end;
          continue;
        }
        if (isIdentStart(c)) {
          const start = pos;
          while (pos < lineEnd && isIdentPart(code[pos]!)) pos++;
          const w = code.slice(start, pos);
          pushToken(out, w === 'true' || w === 'false' ? 'constant' : 'plain', code, start, pos);
          continue;
        }
        pushToken(out, 'plain', code, pos, pos + 1);
        pos++;
      }
    }

    if (nl !== -1) {
      pushToken(out, 'plain', code, nl, nl + 1);
      i = nl + 1;
    } else {
      break;
    }
  }
  return out;
}

function tokenizeDockerfile(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const nl = code.indexOf('\n', i);
    const lineEnd = nl === -1 ? code.length : nl;
    let pos = i;
    while (pos < lineEnd && (code[pos] === ' ' || code[pos] === '\t')) pos++;
    if (pos > i) pushToken(out, 'plain', code, i, pos);

    if (code[pos] === '#') {
      pushToken(out, 'comment', code, pos, lineEnd);
    } else {
      const m = /^([A-Za-z]+)(?=\s|$)/.exec(code.slice(pos, lineEnd));
      if (m && DOCKERFILE_INSTRUCTIONS.has(m[1]!.toUpperCase())) {
        pushToken(out, 'keyword', code, pos, pos + m[1]!.length);
        pos += m[1]!.length;
      }
      while (pos < lineEnd) {
        const ch = code[pos]!;
        if (ch === '"' || ch === "'") {
          const end = Math.min(lineEnd, scanQuotedString(code, pos, ch, false));
          pushToken(out, 'string', code, pos, end);
          pos = end;
          continue;
        }
        if (ch === '$') {
          const start = pos++;
          if (code[pos] === '{') {
            const close = code.indexOf('}', pos + 1);
            pos = close === -1 || close >= lineEnd ? lineEnd : close + 1;
          } else {
            while (pos < lineEnd && isIdentPart(code[pos]!)) pos++;
          }
          pushToken(out, 'variable', code, start, pos);
          continue;
        }
        if (ch === '-' && code[pos + 1] === '-') {
          const start = pos;
          pos += 2;
          while (pos < lineEnd && /[A-Za-z0-9_-]/.test(code[pos]!)) pos++;
          pushToken(out, 'attr', code, start, pos);
          continue;
        }
        if (/[A-Za-z]/.test(ch)) {
          const start = pos;
          while (pos < lineEnd && /[A-Za-z0-9_-]/.test(code[pos]!)) pos++;
          const word = code.slice(start, pos);
          pushToken(out, word.toUpperCase() === 'AS' ? 'keyword' : 'plain', code, start, pos);
          continue;
        }
        pushToken(out, 'plain', code, pos, pos + 1);
        pos++;
      }
    }

    if (nl !== -1) {
      pushToken(out, 'plain', code, nl, nl + 1);
      i = nl + 1;
    } else {
      break;
    }
  }
  return out;
}

function tokenizeCodeFamily(code: string, family: CodeLanguageFamily): CodeToken[] {
  const out: CodeToken[] = [];
  const keywords = KEYWORDS_BY_FAMILY[family] ?? KEYWORDS_BY_FAMILY.generic!;
  const constants = CONSTANTS_BY_FAMILY[family] ?? CONSTANTS_BY_FAMILY.generic!;
  const builtinTypes = BUILTIN_TYPES_BY_FAMILY[family];
  const hashComments = family === 'python' || family === 'scripting';
  const slashComments = family !== 'python';
  const allowBacktickStrings = family === 'js' || family === 'go';

  let i = 0;
  let prevNonSpaceChar = '';

  while (i < code.length) {
    const ch = code[i]!;

    // Line & block comments
    if (slashComments && ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (slashComments && ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }
    if (hashComments && ch === '#') {
      const nl = code.indexOf('\n', i);
      const end = nl === -1 ? code.length : nl;
      pushToken(out, 'comment', code, i, end);
      i = end;
      continue;
    }

    // C/C++ preprocessor directives (`#include`, `#define`, ...)
    if (family === 'c' && ch === '#' && (i === 0 || code[i - 1] === '\n' || /^[ \t]*$/.test(code.slice(code.lastIndexOf('\n', i - 1) + 1, i)))) {
      const start = i++;
      while (i < code.length && /[A-Za-z_]/.test(code[i]!)) i++;
      pushToken(out, 'meta', code, start, i);
      prevNonSpaceChar = '#';
      continue;
    }

    // Rust attributes `#[...]` / `#![...]`
    if (family === 'rust' && ch === '#' && (code[i + 1] === '[' || (code[i + 1] === '!' && code[i + 2] === '['))) {
      const close = code.indexOf(']', i + 2);
      const end = close === -1 ? code.length : close + 1;
      pushToken(out, 'meta', code, i, end);
      i = end;
      prevNonSpaceChar = ']';
      continue;
    }

    // Decorators `@name`
    if (ch === '@' && isIdentStart(code[i + 1] ?? '')) {
      const start = i++;
      while (i < code.length && (isIdentPart(code[i]!) || code[i] === '.')) i++;
      pushToken(out, 'meta', code, start, i);
      prevNonSpaceChar = '@';
      continue;
    }

    // Triple-quoted strings (Python)
    if (family === 'python' && ((ch === '"' && code.startsWith('"""', i)) || (ch === "'" && code.startsWith("'''", i)))) {
      const end = scanTripleQuotedString(code, i, ch);
      pushToken(out, 'string', code, i, end);
      i = end;
      prevNonSpaceChar = ch;
      continue;
    }

    // Strings (and Rust lifetimes `'a` vs char literals `'x'`)
    if (ch === '"' || (allowBacktickStrings && ch === '`')) {
      const end = scanQuotedString(code, i, ch, ch === '`');
      pushToken(out, 'string', code, i, end);
      i = end;
      prevNonSpaceChar = ch;
      continue;
    }
    if (ch === "'") {
      if (family === 'rust' && isIdentStart(code[i + 1] ?? '') && code[i + 2] !== "'") {
        const start = i++;
        while (i < code.length && isIdentPart(code[i]!)) i++;
        pushToken(out, 'meta', code, start, i);
        prevNonSpaceChar = "'";
        continue;
      }
      const end = scanQuotedString(code, i, "'", false);
      pushToken(out, 'string', code, i, end);
      i = end;
      prevNonSpaceChar = "'";
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === '.' && isDigit(code[i + 1]))) {
      const end = scanNumber(code, i);
      pushToken(out, 'number', code, i, end);
      i = end;
      prevNonSpaceChar = '0';
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      while (i < code.length && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);

      // Rust macro invocation `println!(`
      if (family === 'rust' && code[i] === '!') {
        pushToken(out, 'function', code, start, i + 1);
        i++;
        prevNonSpaceChar = '!';
        continue;
      }

      let kind: CodeTokenKind = 'plain';
      if (keywords.has(word)) {
        kind = 'keyword';
      } else if (constants.has(word)) {
        kind = 'constant';
      } else if (builtinTypes?.has(word)) {
        kind = 'type';
      } else if (code[i] === '(') {
        kind = 'function';
      } else if (prevNonSpaceChar === '.') {
        kind = 'property';
      } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(word)) {
        kind = 'constant';
      } else if (/^[A-Z][A-Za-z0-9_]*[a-z]/.test(word)) {
        kind = 'type';
      }

      pushToken(out, kind, code, start, i);
      prevNonSpaceChar = word[word.length - 1] ?? '';
      continue;
    }

    // Operators & punctuation
    if ('=+-*/%<>!&|^~?:'.includes(ch)) {
      pushToken(out, 'operator', code, i, i + 1);
      prevNonSpaceChar = ch;
      i++;
      continue;
    }
    if ('()[]{},.;'.includes(ch)) {
      pushToken(out, 'punctuation', code, i, i + 1);
      prevNonSpaceChar = ch;
      i++;
      continue;
    }

    pushToken(out, 'plain', code, i, i + 1);
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      prevNonSpaceChar = ch;
    }
    i++;
  }

  return out;
}

/**
 * Tokenizes `code` according to `lang`. When `lang` is empty or `text`/
 * `plaintext`, returns a single `'plain'` token covering the whole string.
 */
export function tokenizeCode(code: string, lang?: string | null): CodeToken[] {
  if (!code) return [];
  const family = normalizeCodeLanguage(lang);
  if (!family) {
    return [{ kind: 'plain', text: code, from: 0, to: code.length }];
  }
  switch (family) {
    case 'diff':
      return tokenizeDiff(code);
    case 'json':
      return tokenizeJson(code);
    case 'yaml':
      return tokenizeYaml(code);
    case 'markup':
      return tokenizeMarkup(code);
    case 'css':
      return tokenizeCss(code);
    case 'shell':
      return tokenizeShell(code);
    case 'sql':
      return tokenizeSql(code);
    case 'ini':
      return tokenizeIni(code);
    case 'dockerfile':
      return tokenizeDockerfile(code);
    default:
      return tokenizeCodeFamily(code, family);
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Renders syntax-highlighted tokens as escaped HTML with `note-syn-*` spans. */
export function highlightCodeToHtml(code: string, lang?: string | null): string {
  const tokens = tokenizeCode(code, lang);
  let html = '';
  for (const tok of tokens) {
    const escaped = escapeHtml(tok.text);
    if (tok.kind === 'plain') {
      html += escaped;
    } else {
      html += `<span class="note-syn-${tok.kind}">${escaped}</span>`;
    }
  }
  return html;
}

/**
 * Safely populates `codeEl` with highlighted DOM nodes (no `innerHTML`).
 * Used by CodeMirror Live Preview's `CodeBlockWidget`.
 */
export function renderHighlightedCodeInto(
  codeEl: HTMLElement,
  code: string,
  lang?: string | null,
): void {
  const doc = codeEl.ownerDocument;
  const frag = doc.createDocumentFragment();
  for (const tok of tokenizeCode(code, lang)) {
    if (tok.kind === 'plain') {
      frag.appendChild(doc.createTextNode(tok.text));
    } else {
      const span = doc.createElement('span');
      span.className = `note-syn-${tok.kind}`;
      span.textContent = tok.text;
      frag.appendChild(span);
    }
  }
  codeEl.replaceChildren(frag);
}
