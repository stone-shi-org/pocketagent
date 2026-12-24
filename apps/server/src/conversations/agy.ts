import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import Database from 'better-sqlite3';
import type { AgentEvent } from '@pocketagent/protocol';
import {
  sliceEventsForWindow,
  type HistoryWindowOptions,
} from '../transcript-search/chunker.js';

/**
 * Reading agy's own on-disk conversation transcripts.
 *
 * Unlike Claude Code, agy streams a live conversation and keeps no transcript
 * PocketAgent can read back mid-session (see `AgySession`'s class doc
 * comment), so PocketAgent's own in-memory `EventBuffer` is the only place a
 * live conversation's history lives — gone the moment the session is evicted
 * or the server restarts. `/history`
 * (`routes/sessions.ts`) fell back to `ConversationStore`, which only ever
 * finds Claude's `.jsonl` transcripts, so a finished agy chat always looked
 * empty when reopened. Confirmed live (v1.1.18) that agy keeps its own
 * mirror: `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated
 * /logs/transcript.jsonl`, one NDJSON record per step, keyed directly by the
 * conversation id — no cwd-encoding ambiguity to resolve, unlike Claude's
 * directory-name scheme.
 *
 * `transcript.jsonl` is agy's compact log: any record field over ~4 KB is
 * middle-truncated with `\n<truncated N bytes>\n` and flagged via
 * `truncated_fields: ["content"]`. `transcript_full.jsonl` sits next to it
 * with the same 1:1 lines and untruncated `content`. We read `transcript.jsonl`
 * first (keeping it fast and compatible with older fixtures that lack
 * `transcript_full.jsonl`), and stream only the specific truncated `USER_INPUT`
 * and final `PLANNER_RESPONSE` lines from `transcript_full.jsonl` so long
 * replies render and index in full without loading multi-MB `GENERIC` tool
 * outputs into memory.
 */

/** A pathological compact transcript should not be read into memory whole; none seen live has exceeded a few MB. */
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
/** Streaming safety cap for `transcript_full.jsonl` (which holds untruncated tool outputs and can exceed 8 MB). */
const MAX_FULL_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
/** Annotation files are one-line `.pbtxt` records (~50-200 bytes). */
const MAX_ANNOTATION_BYTES = 64 * 1024;
/** Fast prefix check to skip unneeded lines in `transcript_full.jsonl` without `JSON.parse`. */
const LEADING_STEP_INDEX_RE = /^\{\s*"step_index"\s*:\s*(\d+)\b/;

interface TruncatedTarget {
  eventId: string;
  recordIndex: number;
  stepIndex: number | null;
  jsonLineIndex: number;
}

export interface AgyTranscriptStoreOptions {
  /** Overridable for tests. Defaults to `~/.gemini/antigravity-cli/brain`. */
  brainDir?: string;
  /** Overridable for tests. Defaults to `<parent of brainDir>/annotations` (`~/.gemini/antigravity-cli/annotations`). */
  annotationsDir?: string;
  /** Overridable for tests. Defaults to `<parent of brainDir>/conversation_summaries.db` (`~/.gemini/antigravity-cli/conversation_summaries.db`). */
  summariesDbPath?: string;
}

export class AgyTranscriptStore {
  private readonly brainDir: string;
  private readonly annotationsDir: string;
  private readonly summariesDbPath: string;

  constructor(options: AgyTranscriptStoreOptions = {}) {
    const defaultRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    this.brainDir = options.brainDir ?? path.join(defaultRoot, 'brain');
    const rootDir = options.brainDir ? path.dirname(this.brainDir) : defaultRoot;
    this.annotationsDir = options.annotationsDir ?? path.join(rootDir, 'annotations');
    this.summariesDbPath = options.summariesDbPath ?? path.join(rootDir, 'conversation_summaries.db');
  }

  /**
   * Directory where agy stores artifacts (rendered images, plans, scratch) for
   * a conversation, or `null` when the id is malformed. Validated against the
   * same strict charset as `agyOwesReaction` so no id can walk out of
   * `brainDir`.
   */
  artifactDirFor(conversationId: string): string | null {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(conversationId)) return null;
    return path.join(this.brainDir, conversationId);
  }

  /**
   * Look up agy's own AI-generated title for a conversation (PA-163).
   *
   * Primary source is `annotations/<conversation-id>.pbtxt` (a single-line
   * protobuf text record such as `title:"LLM Java Coding Benchmark Implementation"`),
   * which requires no SQLite access. When the annotation file is missing or
   * carries no `title`, falls back to `conversation_summaries.db` opened
   * read-only (`readonly: true, fileMustExist: true`) because agy writes to it
   * while running. Returns `null` on any error and never throws.
   */
  async titleFor(conversationId: string): Promise<string | null> {
    if (!conversationId || conversationId.includes('/') || conversationId.includes('\\') || conversationId === '..') {
      return null;
    }

    const fromAnnotation = await this.readTitleFromAnnotation(conversationId);
    if (fromAnnotation) return fromAnnotation;

    return this.readTitleFromSummariesDb(conversationId);
  }

  private async readTitleFromAnnotation(conversationId: string): Promise<string | null> {
    const file = path.join(this.annotationsDir, `${conversationId}.pbtxt`);
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ANNOTATION_BYTES) return null;
      const raw = await fs.readFile(file, 'utf8');
      return parsePbtxtTitle(raw);
    } catch {
      return null;
    }
  }

  private readTitleFromSummariesDb(conversationId: string): string | null {
    let db: Database.Database | null = null;
    try {
      db = new Database(this.summariesDbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?')
        .get(conversationId) as { title?: unknown } | undefined;
      if (!row || typeof row.title !== 'string') return null;
      const trimmed = row.title.trim();
      return trimmed || null;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on corrupt/locked db.
      }
    }
  }

  /**
   * Resolves the local `transcript.jsonl` mirror path for one agy conversation,
   * returning `null` if the id is malformed.
   */
  transcriptPathFor(conversationId: string): string | null {
    if (
      !conversationId ||
      conversationId.includes('/') ||
      conversationId.includes('\\') ||
      conversationId.includes('\0') ||
      conversationId === '.' ||
      conversationId === '..'
    ) {
      return null;
    }
    return path.join(this.brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  /**
   * Resolves the local `transcript_full.jsonl` mirror path for one agy
   * conversation, returning `null` if the id is malformed.
   */
  fullTranscriptPathFor(conversationId: string): string | null {
    const compact = this.transcriptPathFor(conversationId);
    return compact ? path.join(path.dirname(compact), 'transcript_full.jsonl') : null;
  }

  /**
   * Reads the full agy transcript file for derived search indexing (not capped
   * to the 400-event display tail), returning file stat metadata + per-event
   * timestamps when present on records. Any kept `USER_INPUT` / final
   * `PLANNER_RESPONSE` record truncated in `transcript.jsonl` is hydrated from
   * `transcript_full.jsonl` when present.
   */
  async readTranscriptForIndex(conversationId: string): Promise<{
    file: string;
    mtimeMs: number;
    size: number;
    events: AgentEvent[];
    eventTimestampsByIndex: Map<number, number>;
  } | null> {
    const file = this.transcriptPathFor(conversationId);
    if (!file) return null;

    let text: string;
    let mtimeMs: number;
    let size: number;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRANSCRIPT_BYTES) return null;
      mtimeMs = stat.mtimeMs;
      size = stat.size;
      text = await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }

    const { events, eventTimestampsByIndex, truncatedByEventId } = parseCompactTranscript(
      text,
      conversationId,
    );
    const fullFile = this.fullTranscriptPathFor(conversationId);
    if (fullFile && truncatedByEventId.size > 0) {
      await hydrateTruncatedEvents(fullFile, conversationId, events, truncatedByEventId);
    }

    return { file, mtimeMs, size, events, eventTimestampsByIndex };
  }

  /**
   * The messages of an agy conversation, as the events the UI already
   * renders. Mirrors `ConversationStore.history()`'s contract exactly (same
   * default cap, same "tail is what matters" trim, `[]` rather than a throw
   * for anything missing or malformed) so `routes/sessions.ts` can pick
   * between the two purely on which agent a session belongs to.
   */
  async history(
    conversationId: string,
    optsOrMaxEvents: number | HistoryWindowOptions = 400,
  ): Promise<AgentEvent[]> {
    const file = this.transcriptPathFor(conversationId);
    if (!file) return [];

    let text: string;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRANSCRIPT_BYTES) return [];
      text = await fs.readFile(file, 'utf8');
    } catch {
      // No local mirror for this conversation id — nothing to show.
      return [];
    }

    const { events, truncatedByEventId } = parseCompactTranscript(text, conversationId);
    const sliced = sliceEventsForWindow(events, optsOrMaxEvents);

    const fullFile = this.fullTranscriptPathFor(conversationId);
    if (fullFile && truncatedByEventId.size > 0) {
      await hydrateTruncatedEvents(fullFile, conversationId, sliced, truncatedByEventId);
    }

    return sliced;
  }
}

function hasTruncatedContent(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record.truncated_fields) &&
    record.truncated_fields.includes('content')
  );
}

function parseCompactTranscript(
  text: string,
  conversationId: string,
): {
  events: AgentEvent[];
  eventTimestampsByIndex: Map<number, number>;
  truncatedByEventId: Map<string, TruncatedTarget>;
} {
  const events: AgentEvent[] = [];
  const eventTimestampsByIndex = new Map<number, number>();
  const truncatedByEventId = new Map<string, TruncatedTarget>();
  let recordIndex = 0;
  let jsonLineIndex = 0;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    const currentJsonLineIndex = jsonLineIndex++;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue; // Never let one malformed line take down the whole read.
    }
    const currentRecordIndex = recordIndex++;
    const event = agyTranscriptRecordToEvent(record, conversationId, currentRecordIndex);
    if (!event) continue;

    const evIdx = events.length;
    events.push(event);
    const r = record as Record<string, unknown>;
    const rawTs = r.timestamp ?? r.createdAt ?? r.created_at;
    const ts = parseAgyTimestampMs(rawTs);
    if (ts !== null) eventTimestampsByIndex.set(evIdx, ts);

    if (hasTruncatedContent(r) && 'id' in event && typeof event.id === 'string') {
      const stepIndex =
        typeof r.step_index === 'number' && Number.isInteger(r.step_index) && r.step_index >= 0
          ? r.step_index
          : null;
      truncatedByEventId.set(event.id, {
        eventId: event.id,
        recordIndex: currentRecordIndex,
        stepIndex,
        jsonLineIndex: currentJsonLineIndex,
      });
    }
  }

  return { events, eventTimestampsByIndex, truncatedByEventId };
}

/**
 * Stream `transcript_full.jsonl` and replace only the events in `events` whose
 * compact record had `truncated_fields` containing `"content"`. Matches by
 * `step_index` when present (falling back to 0-based JSON line offset) and
 * skips `JSON.parse` on unneeded lines so multi-MB tool outputs stay cheap.
 */
async function hydrateTruncatedEvents(
  fullFile: string,
  conversationId: string,
  events: AgentEvent[],
  truncatedByEventId: Map<string, TruncatedTarget>,
): Promise<void> {
  const targetEventIndexById = new Map<string, number>();
  const wantedSteps = new Map<number, TruncatedTarget>();
  const wantedLines = new Map<number, TruncatedTarget>();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (!('id' in ev) || typeof ev.id !== 'string') continue;
    const target = truncatedByEventId.get(ev.id);
    if (!target) continue;
    targetEventIndexById.set(ev.id, i);
    if (target.stepIndex !== null) {
      wantedSteps.set(target.stepIndex, target);
    } else {
      wantedLines.set(target.jsonLineIndex, target);
    }
  }

  let remaining = wantedSteps.size + wantedLines.size;
  if (remaining === 0) return;

  try {
    const stat = await fs.stat(fullFile);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FULL_TRANSCRIPT_BYTES) return;
  } catch {
    return;
  }

  let stream: fsSync.ReadStream | null = null;
  let rl: readline.Interface | null = null;
  try {
    stream = fsSync.createReadStream(fullFile, { encoding: 'utf8' });
    rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let jsonLineIndex = 0;

    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      const currentJsonLineIndex = jsonLineIndex++;

      // Fast path: when all remaining targets are keyed by `step_index` and
      // the line starts with `"step_index": N` (true for every real agy log),
      // skip `JSON.parse` on unneeded lines (especially large tool outputs).
      if (wantedLines.size === 0) {
        const prefixMatch = LEADING_STEP_INDEX_RE.exec(trimmed.slice(0, 64));
        if (prefixMatch && !wantedSteps.has(Number(prefixMatch[1]))) {
          continue;
        }
      }

      let record: unknown;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof record !== 'object' || record === null) continue;
      const r = record as Record<string, unknown>;
      const stepIndex =
        typeof r.step_index === 'number' && Number.isInteger(r.step_index) && r.step_index >= 0
          ? r.step_index
          : null;

      let matched: TruncatedTarget | undefined;
      if (stepIndex !== null && wantedSteps.has(stepIndex)) {
        matched = wantedSteps.get(stepIndex);
        wantedSteps.delete(stepIndex);
      } else if (wantedLines.has(currentJsonLineIndex)) {
        matched = wantedLines.get(currentJsonLineIndex);
        wantedLines.delete(currentJsonLineIndex);
      }
      if (!matched) continue;

      const hydrated = agyTranscriptRecordToEvent(record, conversationId, matched.recordIndex);
      const evIdx = targetEventIndexById.get(matched.eventId);
      if (hydrated && evIdx !== undefined) {
        events[evIdx] = hydrated;
      }
      remaining -= 1;
      if (remaining === 0) break;
    }
  } catch {
    // Fall back to compact records on any read error.
  } finally {
    rl?.close();
    if (stream) {
      stream.on('error', () => {});
      stream.destroy();
    }
  }
}

/**
 * `<USER_REQUEST>...</USER_REQUEST>` is agy's own wrapper around what the
 * user actually typed — confirmed live across dozens of real transcripts,
 * always present verbatim on a `USER_INPUT` record, followed by whichever of
 * `<ADDITIONAL_METADATA>`/`<USER_SETTINGS_CHANGE>` happened to apply that
 * turn. Capturing just the inner text is what makes history read like the
 * chat it was, instead of the prompt-engineering scaffolding around it.
 */
const USER_REQUEST_RE = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/**
 * One transcript line to zero or one event — never more, since (unlike
 * Claude's transcript, which mirrors the live SDK message shape closely
 * enough to reuse `normalizeSdkMessage`) agy's disk format has no equivalent
 * to replay tool calls step by step; this is a readable "what was said",
 * not a full re-render of a turn's work.
 *
 * A `PLANNER_RESPONSE` record can carry the model's `content` *and* pending
 * `tool_calls` in the same line, both mid-turn — confirmed live via a
 * `CHECKPOINT` record (agy's own context-compaction marker) sitting right
 * next to a `USER_INPUT`, and a mid-turn `PLANNER_RESPONSE` that had a
 * `tool_calls` array with essentially no `content` of its own. Only a
 * `PLANNER_RESPONSE` with no `tool_calls` left — the turn's genuine final
 * answer — is shown, the same one thing `AgySession.runTurn` keeps from a
 * *live* turn (`result.response`, per its own doc comment) once it ends;
 * everything in between is the same "the agent is working" narration the
 * live UI does not keep around after the fact either. `GENERIC` records
 * (tool output) and `SYSTEM`-sourced records (`CHECKPOINT`, `SYSTEM_MESSAGE`)
 * are deliberately dropped for the same reason.
 */
export function agyTranscriptRecordToEvent(
  record: unknown,
  conversationId: string,
  index: number,
): AgentEvent | null {
  if (typeof record !== 'object' || record === null) return null;
  const r = record as Record<string, unknown>;
  const type = typeof r.type === 'string' ? r.type : '';
  const content = typeof r.content === 'string' ? r.content : '';
  const id = `hist_agy_${conversationId}_${index}`;

  if (type === 'USER_INPUT') {
    const match = USER_REQUEST_RE.exec(content);
    const text = (match?.[1] ?? content).trim();
    return text ? { kind: 'user_prompt', id, text } : null;
  }

  if (type === 'PLANNER_RESPONSE') {
    if (Array.isArray(r.tool_calls) && r.tool_calls.length > 0) return null;
    const text = content.trim();
    return text ? { kind: 'text', id, text } : null;
  }

  return null;
}

const PBTXT_TITLE_RE = /(?:^|[\s;])title\s*:\s*"((?:[^"\\]|\\.)*)"/;

/**
 * Parse the `title` field from a protobuf text-format `.pbtxt` annotation
 * file, unescaping standard C/textproto escapes (`\"`, `\\`, `\n`, `\r`, `\t`,
 * octal `\000`–`\377` and hex `\xHH` UTF-8 byte sequences, and `\uXXXX` /
 * `\UXXXXXXXX` Unicode escapes).
 */
export function parsePbtxtTitle(raw: string): string | null {
  const match = PBTXT_TITLE_RE.exec(raw);
  if (!match) return null;
  const body = match[1]!;
  const bytes: number[] = [];

  let i = 0;
  while (i < body.length) {
    const nextSlash = body.indexOf('\\', i);
    if (nextSlash === -1) {
      bytes.push(...Buffer.from(body.slice(i), 'utf8'));
      break;
    }
    if (nextSlash > i) {
      bytes.push(...Buffer.from(body.slice(i, nextSlash), 'utf8'));
    }
    i = nextSlash + 1;
    if (i >= body.length) {
      bytes.push(0x5c);
      break;
    }
    const ch = body[i]!;
    if (ch >= '0' && ch <= '7') {
      let oct = ch;
      while (oct.length < 3 && i + oct.length < body.length) {
        const d = body[i + oct.length]!;
        if (d < '0' || d > '7') break;
        oct += d;
      }
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    if (ch === 'x' || ch === 'X') {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1))?.[0];
      if (hex) {
        bytes.push(parseInt(hex, 16) & 0xff);
        i += 1 + hex.length;
        continue;
      }
    }
    if (ch === 'u') {
      const hex = /^[0-9a-fA-F]{4}/.exec(body.slice(i + 1))?.[0];
      if (hex) {
        bytes.push(...Buffer.from(String.fromCodePoint(parseInt(hex, 16)), 'utf8'));
        i += 5;
        continue;
      }
    }
    if (ch === 'U') {
      const hex = /^[0-9a-fA-F]{8}/.exec(body.slice(i + 1))?.[0];
      if (hex) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) {
          bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'));
          i += 9;
          continue;
        }
      }
    }
    switch (ch) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case 'v':
        bytes.push(0x0b);
        break;
      case 'a':
        bytes.push(0x07);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "'":
        bytes.push(0x27);
        break;
      case '?':
        bytes.push(0x3f);
        break;
      default:
        bytes.push(...Buffer.from(ch, 'utf8'));
        break;
    }
    i += 1;
  }

  const decoded = Buffer.from(bytes).toString('utf8').trim();
  return decoded || null;
}

function parseAgyTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 100_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return null;
}
