import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Does `agy` still owe a reactive LLM step that no ACP frame has told us about?
 *
 * Why this exists: `agy acp` has no "reactive turn finished" frame. After a
 * background task completes, `AgySession` settles a reactive turn on
 * `usage_update` (the end of an LLM step) plus a short quiet window. That rule
 * is wrong in one race, found on prod session nL1vy9VTsPJP (2026-11-30): the
 * task finished *while the model was still generating* a step ("…Waiting for
 * results..."). agy then sent the completion, flushed that stale step's text
 * and `usage_update`, and only *then* started the step that reacts to the
 * completion — which took longer than the 750ms window to produce its first
 * frame. PocketAgent emitted `turn_complete`, the run queue handed the working
 * tree to a queued webhook run, and two agents ended up editing one checkout.
 *
 * agy's own on-disk state disambiguates it, measured against v1.5.14 and
 * v1.5.20 (`brain/<conversation>/.system_generated/`):
 *
 *  - `messages/<id>.json` is written the moment a background task finishes,
 *    and its id lands in `messages/read.json` when agy consumes it into the
 *    conversation. An unread message means a wake is queued — at the stale
 *    step's `usage_update` the mailbox held exactly one.
 *  - `logs/transcript.jsonl` gets one record per step. Once the wake is
 *    consumed the last record is a `SYSTEM_MESSAGE` until the reaction step
 *    lands; a step that ends the turn is a `PLANNER_RESPONSE` with no
 *    `tool_calls`, written ~10ms after its final `usage_update`.
 *
 * Fails open: a missing or unparseable file, or a record type this code does
 * not know, answers `false` — the pre-existing timing rule — so a future agy
 * that moves these files can only regress to the old behaviour, never strand
 * `busy`. The caller also bounds how long it will believe `true`.
 */
export interface AgyWakeStateOptions {
  /** `~/.gemini/antigravity-cli/brain`, resolved against the child's HOME. */
  brainDir: string;
  conversationId: string;
  /**
   * Ignore unread messages older than this (epoch ms) — one left over from a
   * previous process that agy never consumed must not hold every settle.
   */
  sinceMs: number;
  /** Also consult the transcript's last record (settle time), not only the mailbox. */
  checkTranscript: boolean;
}

/** Bytes read from the end of `transcript.jsonl`; one record is rarely >64 KB. */
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** Record types after which agy necessarily runs another LLM step. */
const CONTINUES_AFTER = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'GENERIC']);

export function defaultAgyBrainDir(home: string | undefined): string {
  return path.join(home || os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

export function agyOwesReaction(opts: AgyWakeStateOptions): boolean {
  // The id is agy's UUID from `session/new`; refuse anything that could walk.
  if (!/^[A-Za-z0-9-]{8,80}$/.test(opts.conversationId)) return false;
  const root = path.join(opts.brainDir, opts.conversationId, '.system_generated');
  if (hasUnreadWake(path.join(root, 'messages'), opts.conversationId, opts.sinceMs)) return true;
  if (!opts.checkTranscript) return false;
  return lastStepContinues(path.join(root, 'logs', 'transcript.jsonl'));
}

function hasUnreadWake(dir: string, conversationId: string, sinceMs: number): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  let read: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'read.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') read = parsed as Record<string, unknown>;
  } catch {
    // No read.json yet: every message is unread.
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'read.json') continue;
    const id = name.slice(0, -'.json'.length);
    if (read[id]) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.mtimeMs < sinceMs) continue;
      const msg: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!msg || typeof msg !== 'object') continue;
      const recipient = (msg as { recipient?: unknown }).recipient;
      // A message addressed to someone else (a subagent) is not this wake.
      if (typeof recipient === 'string' && recipient !== conversationId) continue;
      return true;
    } catch {
      // Being written or removed under us: the next poll sees it whole.
      continue;
    }
  }
  return false;
}

function lastStepContinues(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    if (len === 0) return false;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // The last line may be half-written; take the last one that parses.
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let rec: { type?: unknown; tool_calls?: unknown };
      try {
        rec = JSON.parse(line) as typeof rec;
      } catch {
        // A partial final line (or the cut-off first line of the tail window).
        continue;
      }
      if (typeof rec.type !== 'string') return false;
      if (CONTINUES_AFTER.has(rec.type)) return true;
      if (rec.type === 'PLANNER_RESPONSE') {
        return Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
      }
      return false;
    }
    return false;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}
