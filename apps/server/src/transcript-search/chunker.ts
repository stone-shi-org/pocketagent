import crypto from 'node:crypto';
import { sanitizeUntrustedText, type AgentEvent, type ToolUseEvent } from '@pocketagent/protocol';
import { DEFAULT_CHUNK_MAX_CHARS, splitTextByTokenBudget } from '../doc-workspaces/chunker.js';

export { DEFAULT_CHUNK_MAX_CHARS };

/** Upper bound on compact per-turn tool summary length so tool-heavy turns stay concise. */
const MAX_TOOL_SUMMARY_CHARS = 600;
/** Max length of a single command or query fragment inside a tool summary item. */
const MAX_TOOL_COMMAND_CHARS = 160;
const MAX_TOOL_PATH_CHARS = 180;
const MAX_TOOL_QUERY_CHARS = 100;
/** Safety cap for `all=1` history queries so a pathological transcript cannot OOM the browser. */
export const MAX_ALL_HISTORY_EVENTS = 10_000;
/** Default bounded window size matching existing `maxEvents = 400` history contract. */
export const DEFAULT_HISTORY_MAX_EVENTS = 400;

export interface TranscriptTurn {
  /** 0-based index among non-empty logical turns in the conversation. */
  turnIndex: number;
  /** Event id of the turn anchor (`user_prompt.id`, or first assistant/tool event id). */
  eventId: string | null;
  /** Inclusive index into the raw `AgentEvent[]` array where this turn begins. */
  startEventIndex: number;
  /** Inclusive index into the raw `AgentEvent[]` array where this turn ends. */
  endEventIndex: number;
  /** Wall-clock timestamp (epoch ms) of the turn, when known. */
  turnAt: number | null;
  userPrompt: string;
  assistantTexts: string[];
  toolEntries: string[];
  toolSummary: string;
}

export interface TranscriptChunkDraft {
  ordinal: number;
  turnIndex: number;
  eventId: string | null;
  toolSummary: string;
  content: string;
  chunkSha256: string;
  turnAt: number | null;
}

export interface ChunkTranscriptOptions {
  /** Maximum characters per chunk (defaults to `DEFAULT_CHUNK_MAX_CHARS` = 3,200 ≈ 800 tokens). */
  maxChars?: number;
  /**
   * Optional per-event timestamps (epoch ms) keyed by event index in `events`,
   * used when on-disk transcripts carry per-line timestamps that `AgentEvent`
   * itself does not model (e.g. Claude/Pi/Agy JSONL records).
   */
  eventTimestampsByIndex?: ReadonlyMap<number, number>;
  /** Fallback timestamp when a turn carries neither `turn_complete.completedAt` nor per-line timestamps. */
  defaultTurnAt?: number | null;
}

export interface HistoryWindowOptions {
  maxEvents?: number;
  aroundEventId?: string;
  aroundTurnIndex?: number;
  all?: boolean;
}

function normalizeInline(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1).trimEnd()}…` : collapsed;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const PATH_INPUT_KEYS = [
  'file_path',
  'filePath',
  'path',
  'notebook_path',
  'target_file',
  'rel_path',
  'relPath',
  'from_path',
  'to_path',
  'old_path',
  'new_path',
  'fromPath',
  'toPath',
  'oldPath',
  'newPath',
  'source',
  'destination',
  'file',
] as const;

const COMMAND_INPUT_KEYS = ['command', 'cmd', 'CommandLine', 'commandLine'] as const;

const QUERY_INPUT_KEYS = ['pattern', 'query', 'url', 'glob'] as const;

/**
 * Extracts a compact, searchable summary for one `tool_use` event:
 * tool name, touched file paths, and shell commands (never large raw file
 * contents, diffs, patches, or `tool_result` bodies).
 */
export function formatCompactToolUse(event: ToolUseEvent): string {
  const name = normalizeInline(event.name || 'tool', 64) || 'tool';
  const input = event.input && typeof event.input === 'object' ? event.input : {};

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const addPath = (raw: string | null) => {
    if (!raw) return;
    // Skip strings that look like multi-line blobs rather than paths.
    if (raw.includes('\n') || raw.length > 512) return;
    const clean = normalizeInline(raw, MAX_TOOL_PATH_CHARS);
    if (!clean || seenPaths.has(clean)) return;
    seenPaths.add(clean);
    paths.push(clean);
  };

  addPath(event.filePath);
  for (const key of PATH_INPUT_KEYS) {
    addPath(asNonEmptyString(input[key]));
  }
  for (const arrayKey of ['paths', 'files'] as const) {
    const arr = input[arrayKey];
    if (Array.isArray(arr)) {
      for (const item of arr.slice(0, 5)) {
        addPath(asNonEmptyString(item));
      }
    }
  }

  let command: string | null = null;
  for (const key of COMMAND_INPUT_KEYS) {
    const candidate = asNonEmptyString(input[key]);
    if (candidate) {
      command = normalizeInline(candidate, MAX_TOOL_COMMAND_CHARS);
      break;
    }
  }
  if (!command && Array.isArray(input.argv)) {
    const parts = input.argv.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (parts.length > 0) {
      command = normalizeInline(parts.join(' '), MAX_TOOL_COMMAND_CHARS);
    }
  }

  let queryArg: string | null = null;
  if (!command && paths.length === 0) {
    for (const key of QUERY_INPUT_KEYS) {
      const candidate = asNonEmptyString(input[key]);
      if (candidate) {
        queryArg = normalizeInline(candidate, MAX_TOOL_QUERY_CHARS);
        break;
      }
    }
  }

  const details: string[] = [];
  if (paths.length > 0) details.push(paths.slice(0, 3).join(', '));
  if (command) details.push(command);
  else if (queryArg) details.push(queryArg);

  if (details.length === 0) return name;
  return `${name}: ${details.join(' · ')}`;
}

function buildCompactToolSummary(entries: readonly string[]): string {
  if (entries.length === 0) return '';
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }

  let out = '';
  for (const entry of deduped) {
    const next = out ? `${out}; ${entry}` : entry;
    if (next.length > MAX_TOOL_SUMMARY_CHARS) {
      if (!out) {
        out = `${entry.slice(0, MAX_TOOL_SUMMARY_CHARS - 1).trimEnd()}…`;
      } else if (out.length + 2 <= MAX_TOOL_SUMMARY_CHARS) {
        out = `${out}…`;
      }
      break;
    }
    out = next;
  }
  return out;
}

/**
 * Computes a deterministic content-addressed SHA-256 hash for a transcript chunk.
 * Depends strictly on chunk content + compact tool summary so unchanged turns
 * in a growing conversation produce identical hashes and skip re-embedding in
 * Phase 2 (PA-322).
 */
export function computeTranscriptChunkSha256(content: string, toolSummary: string): string {
  return crypto
    .createHash('sha256')
    .update('v1\0')
    .update(content)
    .update('\0')
    .update(toolSummary)
    .digest('hex');
}

interface PendingTurn {
  eventId: string | null;
  startEventIndex: number;
  endEventIndex: number;
  turnAt: number | null;
  userPrompt: string;
  assistantTexts: string[];
  toolEntries: string[];
  hasUserPrompt: boolean;
}

/**
 * Groups an `AgentEvent[]` stream into logical turns (Option A).
 *
 * Shared by both `chunkTranscriptEvents` (for indexing) and
 * `sliceEventsForWindow` (for jump-to-turn history slicing) so `turnIndex`
 * values in `transcript_chunks` always map deterministically to the same turn
 * in history responses.
 */
export function groupEventsIntoTurns(
  events: readonly AgentEvent[],
  opts: Pick<ChunkTranscriptOptions, 'eventTimestampsByIndex' | 'defaultTurnAt'> = {},
): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: PendingTurn | null = null;

  const flush = () => {
    if (!current) return;
    const toolSummary = buildCompactToolSummary(current.toolEntries);
    const hasSearchableContent =
      current.userPrompt.length > 0 ||
      current.assistantTexts.length > 0 ||
      toolSummary.length > 0;
    if (hasSearchableContent) {
      turns.push({
        turnIndex: turns.length,
        eventId: current.eventId,
        startEventIndex: current.startEventIndex,
        endEventIndex: current.endEventIndex,
        turnAt: current.turnAt ?? opts.defaultTurnAt ?? null,
        userPrompt: current.userPrompt,
        assistantTexts: current.assistantTexts,
        toolEntries: current.toolEntries,
        toolSummary,
      });
    }
    current = null;
  };

  const ensureTurn = (index: number, fallbackEventId: string | null): PendingTurn => {
    if (!current) {
      current = {
        eventId: fallbackEventId,
        startEventIndex: index,
        endEventIndex: index,
        turnAt: null,
        userPrompt: '',
        assistantTexts: [],
        toolEntries: [],
        hasUserPrompt: false,
      };
    } else {
      current.endEventIndex = index;
      if (current.eventId === null && fallbackEventId !== null) {
        current.eventId = fallbackEventId;
      }
    }
    return current;
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const lineTs = opts.eventTimestampsByIndex?.get(i);

    switch (ev.kind) {
      case 'user_prompt': {
        // Every user prompt starts a new logical turn.
        flush();
        const text = ev.text.trim();
        current = {
          eventId: ev.id || null,
          startEventIndex: i,
          endEventIndex: i,
          turnAt: typeof lineTs === 'number' && Number.isFinite(lineTs) ? Math.round(lineTs) : null,
          userPrompt: text,
          assistantTexts: [],
          toolEntries: [],
          hasUserPrompt: true,
        };
        break;
      }

      case 'text': {
        const text = ev.text.trim();
        if (!text) {
          if (current) current.endEventIndex = i;
          break;
        }
        const turn = ensureTurn(i, ev.id || null);
        turn.assistantTexts.push(text);
        if (typeof lineTs === 'number' && Number.isFinite(lineTs)) {
          turn.turnAt = Math.round(lineTs);
        }
        break;
      }

      case 'tool_use': {
        const turn = ensureTurn(i, ev.id || null);
        turn.toolEntries.push(formatCompactToolUse(ev));
        if (typeof lineTs === 'number' && Number.isFinite(lineTs)) {
          turn.turnAt = Math.round(lineTs);
        }
        break;
      }

      case 'turn_complete': {
        if (current) {
          current.endEventIndex = i;
          if (typeof ev.completedAt === 'number' && Number.isFinite(ev.completedAt)) {
            current.turnAt = Math.round(ev.completedAt);
          } else if (typeof lineTs === 'number' && Number.isFinite(lineTs)) {
            current.turnAt = Math.round(lineTs);
          }
          flush();
        }
        break;
      }

      // Explicitly excluded from indexed text: raw `tool_result` bodies,
      // `thinking` / `thinking_delta` blocks, streaming deltas, and protocol
      // control/metadata events. Still advance `endEventIndex` when inside an
      // open turn so history windowing keeps the full turn intact.
      case 'thinking':
      case 'thinking_delta':
      case 'tool_result':
      case 'text_delta':
      case 'permission_request':
      case 'permission_resolved':
      case 'browser_help_request':
      case 'browser_help_resolved':
      case 'notice':
      case 'rate_limit':
      case 'command_output':
      case 'turn_suggestions':
      case 'prompt_suggestion':
      case 'tts_audio':
      case 'page_delta':
      case 'context_compaction': {
        if (current) {
          current.endEventIndex = i;
        }
        break;
      }

      default:
        // Session/catalog metadata (`session_started`, `commands_available`, etc.)
        break;
    }
  }

  flush();
  return turns;
}

function formatTurnBody(turn: TranscriptTurn): string {
  const parts: string[] = [];
  if (turn.userPrompt) {
    parts.push(`User:\n${turn.userPrompt}`);
  }
  if (turn.assistantTexts.length > 0) {
    parts.push(`Assistant:\n${turn.assistantTexts.join('\n\n')}`);
  }
  if (parts.length === 0 && turn.toolSummary) {
    parts.push(`Tools: ${turn.toolSummary}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * Converts a normalized `AgentEvent[]` stream into turn-grouped chunks ready
 * for `transcript_chunks` + `transcript_chunks_fts`.
 *
 * - Indexes user prompts + assistant replies + compact tool summaries.
 * - Excludes raw `tool_result` bodies and `thinking` blocks.
 * - Splits oversized turns at `maxChars` (default 3,200 chars ≈ 800 tokens),
 *   preferring paragraph/line/word boundaries via `splitTextByTokenBudget`.
 * - Preserves `turnIndex`, `eventId`, and `turnAt` on every chunk.
 */
export function chunkTranscriptEvents(
  events: readonly AgentEvent[],
  opts: ChunkTranscriptOptions = {},
): { turns: TranscriptTurn[]; chunks: TranscriptChunkDraft[] } {
  const maxChars = Math.max(128, opts.maxChars ?? DEFAULT_CHUNK_MAX_CHARS);
  const turns = groupEventsIntoTurns(events, opts);
  const chunks: TranscriptChunkDraft[] = [];

  for (const turn of turns) {
    const body = formatTurnBody(turn);
    if (!body) continue;
    const pieces = splitTextByTokenBudget(body, maxChars);
    for (const content of pieces) {
      chunks.push({
        ordinal: chunks.length,
        turnIndex: turn.turnIndex,
        eventId: turn.eventId,
        toolSummary: turn.toolSummary,
        content,
        chunkSha256: computeTranscriptChunkSha256(content, turn.toolSummary),
        turnAt: turn.turnAt,
      });
    }
  }

  return { turns, chunks };
}

function eventMatchesId(event: AgentEvent, targetId: string): boolean {
  if ('id' in event && typeof event.id === 'string' && event.id === targetId) {
    return true;
  }
  if (event.kind === 'turn_complete' && event.turnId === targetId) {
    return true;
  }
  return false;
}

/**
 * Slices a full `AgentEvent[]` transcript according to optional jump-to-turn
 * window parameters (`aroundEventId`, `aroundTurnIndex`, `all`, `maxEvents`).
 *
 * - Default (no window params): returns the tail `maxEvents` (400), preserving
 *   the pre-PA-321 contract identically.
 * - `all: true`: returns up to `MAX_ALL_HISTORY_EVENTS` events.
 * - `aroundEventId` / `aroundTurnIndex`: returns a bounded window centered on
 *   the matched turn so opening an early search hit in a long conversation
 *   always includes the matched turn instead of dropping it.
 */
export function sliceEventsForWindow(
  events: AgentEvent[],
  opts?: HistoryWindowOptions | number,
): AgentEvent[] {
  if (typeof opts === 'number') {
    const cap = Math.max(1, opts);
    return events.length > cap ? events.slice(-cap) : events;
  }

  if (opts?.all === true) {
    return events.length > MAX_ALL_HISTORY_EVENTS
      ? events.slice(-MAX_ALL_HISTORY_EVENTS)
      : events;
  }

  const maxEvents = Math.max(
    1,
    Math.min(MAX_ALL_HISTORY_EVENTS, Math.floor(opts?.maxEvents ?? DEFAULT_HISTORY_MAX_EVENTS)),
  );
  const aroundEventId = opts?.aroundEventId?.trim() || undefined;
  const aroundTurnIndex =
    typeof opts?.aroundTurnIndex === 'number' &&
    Number.isInteger(opts.aroundTurnIndex) &&
    opts.aroundTurnIndex >= 0
      ? opts.aroundTurnIndex
      : undefined;

  if (!aroundEventId && aroundTurnIndex === undefined) {
    return events.length > maxEvents ? events.slice(-maxEvents) : events;
  }

  if (events.length <= maxEvents) {
    return events;
  }

  const turns = groupEventsIntoTurns(events);
  let targetStart = -1;
  let targetEnd = -1;

  if (aroundEventId) {
    const matchedIdx = events.findIndex((ev) => eventMatchesId(ev, aroundEventId));
    if (matchedIdx !== -1) {
      const owningTurn = turns.find(
        (t) => matchedIdx >= t.startEventIndex && matchedIdx <= t.endEventIndex,
      );
      if (owningTurn) {
        targetStart = owningTurn.startEventIndex;
        targetEnd = owningTurn.endEventIndex;
      } else {
        targetStart = matchedIdx;
        targetEnd = matchedIdx;
      }
    }
  }

  if (targetStart === -1 && aroundTurnIndex !== undefined) {
    const matchedTurn = turns.find((t) => t.turnIndex === aroundTurnIndex);
    if (matchedTurn) {
      targetStart = matchedTurn.startEventIndex;
      targetEnd = matchedTurn.endEventIndex;
    }
  }

  if (targetStart === -1) {
    return events.length > maxEvents ? events.slice(-maxEvents) : events;
  }

  const targetLen = targetEnd - targetStart + 1;
  if (targetLen >= maxEvents) {
    // Always include the full matched turn (up to the absolute safety cap).
    const cappedEnd = Math.min(targetEnd + 1, targetStart + MAX_ALL_HISTORY_EVENTS);
    return events.slice(targetStart, cappedEnd);
  }

  const remaining = maxEvents - targetLen;
  const before = Math.floor(remaining / 2);
  let start = Math.max(0, targetStart - before);
  let end = Math.min(events.length, start + maxEvents);
  // If we hit the end of the array, reclaim unused trailing budget at the front.
  if (end - start < maxEvents) {
    start = Math.max(0, end - maxEvents);
  }
  // Guarantee the entire matched turn stays inside [start, end).
  if (start > targetStart) start = targetStart;
  if (end <= targetEnd) end = Math.min(events.length, targetEnd + 1);

  return events.slice(start, end);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a safe SQLite FTS5 `MATCH` query aligned with FTS5's `unicode61`
 * tokenizer.
 *
 * Unlike `buildFtsMatchQuery` (which strips punctuation inside whitespace words
 * and ORs tokens for memory recall), transcript search queries frequently name
 * hyphenated/snake_case identifiers, ticket keys, and file paths (`PA-321`,
 * `auth/index.ts`, `my_func_name`). Splitting each whitespace word on
 * non-alphanumeric separators into an adjacent FTS5 phrase (`"PA 321"`) and
 * joining separate words with `AND` matches `unicode61` tokenization accurately
 * while safely quoting every token against FTS5 operator injection.
 */
export function buildTranscriptFtsQuery(text: string): string | null {
  const words = text.trim().split(/\s+/).filter(Boolean).slice(0, 32);
  const clauses: string[] = [];
  for (const word of words) {
    const parts = word.match(/[\p{L}\p{N}]+/gu);
    if (!parts || parts.length === 0) continue;
    clauses.push(`"${parts.join(' ')}"`);
  }
  if (clauses.length === 0) return null;
  return clauses.join(' AND ');
}

/**
 * Extracts normalized search highlight terms from a user query (Unicode
 * letters/digits, deduplicated, longest-first so shorter substrings do not
 * split longer terms).
 */
function extractHighlightTokens(query: string): string[] {
  const raw = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw) {
    const lower = tok.toLowerCase();
    if (!lower || seen.has(lower)) continue;
    seen.add(lower);
    out.push(tok);
  }
  return out.sort((a, b) => b.length - a.length).slice(0, 16);
}

/**
 * Builds a clean, centered excerpt for a search hit with matched query tokens
 * wrapped in `<mark>…</mark>` markers.
 *
 * Any literal `<mark>`/`</mark>` tags already present in untrusted transcript
 * text are neutralized before inserting markers, and the text is passed through
 * `sanitizeUntrustedText` to strip control characters and bidi overrides.
 */
export function buildHighlightedSnippet(
  rawContent: string,
  rawToolSummary: string,
  query: string,
  maxChars = 240,
): string {
  const cleanContent = sanitizeUntrustedText(rawContent).replace(/\s+/g, ' ').trim();
  const cleanTools = sanitizeUntrustedText(rawToolSummary).replace(/\s+/g, ' ').trim();
  const tokens = extractHighlightTokens(query);

  const findFirstMatch = (text: string): number => {
    if (!text || tokens.length === 0) return -1;
    const lower = text.toLowerCase();
    let best = -1;
    for (const tok of tokens) {
      const idx = lower.indexOf(tok.toLowerCase());
      if (idx !== -1 && (best === -1 || idx < best)) {
        best = idx;
      }
    }
    return best;
  };

  let base = cleanContent;
  let matchIdx = findFirstMatch(cleanContent);
  if (matchIdx === -1 && cleanTools) {
    const toolMatchIdx = findFirstMatch(cleanTools);
    if (toolMatchIdx !== -1) {
      base = cleanTools;
      matchIdx = toolMatchIdx;
    }
  }
  if (!base) base = cleanTools;
  if (!base) return '';

  let excerpt: string;
  if (base.length <= maxChars) {
    excerpt = base;
  } else if (matchIdx === -1) {
    excerpt = `${base.slice(0, maxChars).trimEnd()}…`;
  } else {
    let start = Math.max(0, matchIdx - 70);
    if (start > 0) {
      // Snap forward to the next word boundary if nearby, without passing matchIdx.
      const nextSpace = base.indexOf(' ', start);
      if (nextSpace !== -1 && nextSpace < matchIdx && nextSpace - start <= 20) {
        start = nextSpace + 1;
      }
    }
    let end = Math.min(base.length, start + maxChars);
    if (end < base.length) {
      const lastSpace = base.lastIndexOf(' ', end);
      if (lastSpace > matchIdx && end - lastSpace <= 20) {
        end = lastSpace;
      }
    }
    const slice = base.slice(start, end).trim();
    excerpt = `${start > 0 ? '…' : ''}${slice}${end < base.length ? '…' : ''}`;
  }

  // Neutralize any pre-existing `<mark>` / `</mark>` in untrusted transcript text
  // so downstream renderers splitting on `<mark>…</mark>` only highlight real matches.
  const safeExcerpt = excerpt.replace(/<\/?mark>/gi, '');
  if (tokens.length === 0) return safeExcerpt;

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'giu');
  const highlighted = safeExcerpt.replace(pattern, '<mark>$1</mark>');
  // Merge adjacent highlights separated only by whitespace (`<mark>a</mark> <mark>b</mark>` -> `<mark>a b</mark>`).
  return highlighted.replace(/<\/mark>(\s+)<mark>/g, '$1');
}
