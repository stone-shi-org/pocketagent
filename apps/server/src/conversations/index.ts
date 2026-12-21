import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { clampTitle, PromptImage, type AgentEvent, type ConversationInfo } from '@pocketagent/protocol';
import { normalizeSdkMessage } from '../sessions/normalize.js';
import { canonicalizePath, canonicalPathKey } from '../path-identity.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import {
  sliceEventsForWindow,
  type HistoryWindowOptions,
} from '../transcript-search/chunker.js';

const execFileAsync = promisify(execFile);

/**
 * Discovery of Claude Code conversations that already exist on disk.
 *
 * Claude Code persists every session as JSONL under
 * `~/.claude/projects/<cwd-with-slashes-and-dots-replaced-by-dashes>/<session-id>.jsonl`.
 * That makes a conversation resumable long after the terminal that started it
 * has gone — which is the point: you can pick up on a phone what you began at
 * a desk, without touching the original process.
 *
 * Two rules keep this safe:
 *   1. Only conversations whose directory is inside a configured workspace root
 *      are ever listed. Otherwise the phone becomes a way to reach anything the
 *      user has ever opened a terminal in.
 *   2. Liveness is reported, never assumed away. Resuming a conversation that
 *      another process is still driving forks by default.
 */

/** Read only the head and tail of a transcript; some are tens of megabytes. */
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 256 * 1024;
/** Upper bound on reading a full transcript file for indexing so a pathological file cannot OOM. */
const MAX_INDEX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

export interface ClaudeTranscriptFileEntry {
  file: string;
  mtimeMs: number;
  size: number;
}

export interface ClaudeTranscriptForIndex {
  id: string;
  cwd: string;
  title: string;
  gitBranch: string | null;
  file: string;
  mtimeMs: number;
  size: number;
  events: AgentEvent[];
  eventTimestampsByIndex: Map<number, number>;
}

/**
 * How many probe transcripts `list()` will read past its own limit before it
 * gives up and answers short.
 *
 * Skipping a probe must not consume the caller's budget, or a directory that
 * accumulated a few hundred of them (the usage poller filed one every five
 * minutes for weeks before it was pointed at the temp directory — see
 * `usage/probe-cwd.ts`) would push every real chat out of `list(40)`. But the
 * scan still has to be bounded: this runs on every `/api/projects` poll, and
 * a directory of thousands must not turn into thousands of reads each time.
 */
const MAX_PROBE_SKIPS = 200;

export interface ConversationStoreOptions {
  /** Overridable for tests. Defaults to `~/.claude/projects`. */
  projectsDir?: string;
  workspaces: WorkspaceRegistry;
  /** Injectable for tests; returns cwds of currently running agent processes. */
  listRunningCwds?: () => Promise<string[]>;
  /** Injectable for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export class ConversationStore {
  private readonly projectsDir: string;
  private readonly workspaces: WorkspaceRegistry;
  private readonly listRunningCwds: () => Promise<string[]>;
  private readonly platform: NodeJS.Platform;

  constructor(options: ConversationStoreOptions) {
    this.projectsDir =
      options.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
    this.workspaces = options.workspaces;
    this.listRunningCwds = options.listRunningCwds ?? listRunningAgentCwds;
    this.platform = options.platform ?? process.platform;
  }

  /**
   * Every resumable conversation inside the configured workspace roots, newest
   * first. `limit` bounds the work: a long-lived install can accumulate
   * hundreds of transcripts and each one costs a read.
   */
  async list(limit = 40): Promise<ConversationInfo[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.projectsDir);
    } catch {
      // No Claude Code history on this machine yet.
      return [];
    }

    const normalizeCwdKey = (value: string): string =>
      canonicalPathKey(value, { platform: this.platform });
    const liveCwds = new Set((await this.listRunningCwds()).map(normalizeCwdKey));

    // Cheap necessary condition: a conversation under root R lives in a
    // directory whose encoded name starts with the encoded root. This is a
    // prefix test on the *encoded* form, so it is unaffected by directory names
    // that themselves contain dashes.
    const prefixes = this.workspaces
      .getRoots()
      .map((root) => encodeProjectDir(root, this.platform));
    const candidateDirs = entries.filter((entry) =>
      matchesEncodedPrefix(entry, prefixes, this.platform),
    );

    const files: { file: string; mtime: number; size: number }[] = [];
    for (const entry of candidateDirs) {
      const dir = path.join(this.projectsDir, entry);
      let names: string[];
      try {
        names = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(dir, name);
        try {
          const stat = await fs.stat(file);
          if (!stat.isFile() || stat.size === 0) continue;
          files.push({ file, mtime: stat.mtimeMs, size: stat.size });
        } catch {
          /* vanished between readdir and stat */
        }
      }
    }

    files.sort((a, b) => b.mtime - a.mtime);

    const results: ConversationInfo[] = [];
    // The newest transcript in a directory that has a live agent is the one
    // most likely being written to right now.
    const claimedLive = new Set<string>();

    for (const entry of files.slice(0, limit + MAX_PROBE_SKIPS)) {
      if (results.length >= limit) break;
      const meta = await readTranscriptMeta(entry.file);

      // Not a conversation: a headless `-p "/usage"`-style probe leaves a
      // transcript behind exactly like a real session does, and listing those
      // fills the project tree with chats nobody started.
      if (meta.localCommandOnly) continue;

      // The transcript records its own working directory, which is
      // authoritative — the directory-name encoding is lossy, so a path
      // reconstructed from it cannot be trusted for a containment decision.
      if (!meta.cwd) continue;
      let cwd: string;
      try {
        cwd = await this.workspaces.resolveWorkspacePath(meta.cwd);
      } catch {
        // Outside a workspace root, or the directory is gone.
        continue;
      }

      const id = meta.sessionId ?? path.basename(entry.file, '.jsonl');
      const liveKey = normalizeCwdKey(cwd);
      const directoryBusy = liveCwds.has(liveKey);
      const probablyLive = directoryBusy && !claimedLive.has(liveKey);
      if (probablyLive) claimedLive.add(liveKey);

      results.push({
        id,
        cwd,
        workspaceLabel: this.workspaces.labelFor(cwd),
        title: meta.title ?? 'Untitled conversation',
        lastPrompt: meta.lastPrompt,
        gitBranch: meta.gitBranch,
        updatedAt: Math.round(entry.mtime),
        sizeBytes: entry.size,
        messageCount: meta.messageCount,
        directoryBusy,
        probablyLive,
      });
    }

    return results;
  }

  /** Look up one conversation, enforcing the same containment rules. */
  async find(id: string): Promise<ConversationInfo | null> {
    const all = await this.list(200);
    const recent = all.find((c) => c.id === id);
    if (recent) return recent;
    return this.findDirect(id);
  }

  /**
   * Direct lookup of `<id>.jsonl` across candidate workspace project dirs so
   * historical conversations older than `list(200)` (e.g. opened from
   * transcript search) remain reachable while strictly enforcing workspace
   * containment via `workspaces.resolveWorkspacePath(meta.cwd)`.
   */
  private async findDirect(id: string): Promise<ConversationInfo | null> {
    if (!id || id.includes('/') || id.includes('\\') || id.includes('\0') || id === '.' || id === '..') {
      return null;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(this.projectsDir);
    } catch {
      return null;
    }
    const prefixes = this.workspaces
      .getRoots()
      .map((root) => encodeProjectDir(root, this.platform));
    const candidateDirs = entries.filter((entry) =>
      matchesEncodedPrefix(entry, prefixes, this.platform),
    );
    const filename = `${id}.jsonl`;
    for (const entry of candidateDirs) {
      const file = path.join(this.projectsDir, entry, filename);
      let stat: fsSync.Stats;
      try {
        stat = await fs.stat(file);
        if (!stat.isFile() || stat.size === 0) continue;
      } catch {
        continue;
      }
      const meta = await readTranscriptMeta(file);
      if (meta.localCommandOnly || !meta.cwd) continue;
      let cwd: string;
      try {
        cwd = await this.workspaces.resolveWorkspacePath(meta.cwd);
      } catch {
        continue;
      }
      const resolvedId = meta.sessionId ?? id;
      if (resolvedId !== id) continue;
      const normalizeCwdKey = (value: string): string =>
        canonicalPathKey(value, { platform: this.platform });
      const liveCwds = new Set((await this.listRunningCwds()).map(normalizeCwdKey));
      const directoryBusy = liveCwds.has(normalizeCwdKey(cwd));
      return {
        id: resolvedId,
        cwd,
        workspaceLabel: this.workspaces.labelFor(cwd),
        title: meta.title ?? 'Untitled conversation',
        lastPrompt: meta.lastPrompt,
        gitBranch: meta.gitBranch,
        updatedAt: Math.round(stat.mtimeMs),
        sizeBytes: stat.size,
        messageCount: meta.messageCount,
        directoryBusy,
        probablyLive: false,
      };
    }
    return null;
  }

  /**
   * Lists every Claude Code `.jsonl` transcript file under candidate project
   * directories matching configured workspace roots (uncapped by the home
   * screen's `limit = 60` budget). Callers must still verify each transcript's
   * embedded `cwd` via `readTranscriptForIndex` / `workspaces.resolveWorkspacePath`.
   */
  async listAllTranscriptFiles(): Promise<ClaudeTranscriptFileEntry[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.projectsDir);
    } catch {
      return [];
    }
    const prefixes = this.workspaces
      .getRoots()
      .map((root) => encodeProjectDir(root, this.platform));
    if (prefixes.length === 0) return [];

    const candidateDirs = entries.filter((entry) =>
      matchesEncodedPrefix(entry, prefixes, this.platform),
    );
    const files: ClaudeTranscriptFileEntry[] = [];
    for (const entry of candidateDirs) {
      const dir = path.join(this.projectsDir, entry);
      let names: string[];
      try {
        names = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const file = path.join(dir, name);
        try {
          const stat = await fs.stat(file);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INDEX_TRANSCRIPT_BYTES) continue;
          files.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          /* vanished between readdir and stat */
        }
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files;
  }

  /** Resolves the on-disk `.jsonl` path for one known Claude conversation inside configured workspace roots. */
  async transcriptPathFor(cwd: string, id: string): Promise<string | null> {
    if (!id || id.includes('/') || id.includes('\\') || id.includes('\0') || id === '.' || id === '..') {
      return null;
    }
    let resolved: string;
    try {
      resolved = await this.workspaces.resolveWorkspacePath(cwd);
    } catch {
      return null;
    }
    const dir = await this.resolveProjectDir(resolved);
    return path.join(dir, `${id}.jsonl`);
  }

  /**
   * Single-pass parse of a Claude Code `.jsonl` transcript file for derived
   * search indexing: extracts metadata + all non-sidechain normalized events +
   * per-event timestamps while strictly verifying `cwd` via
   * `WorkspaceRegistry.resolveWorkspacePath` and skipping `localCommandOnly`
   * probes.
   */
  async readTranscriptForIndex(file: string): Promise<ClaudeTranscriptForIndex | null> {
    let stat: fsSync.Stats;
    let text: string;
    try {
      stat = await fs.stat(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INDEX_TRANSCRIPT_BYTES) return null;
      text = await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }

    let sessionId: string | null = null;
    let rawCwd: string | null = null;
    let gitBranch: string | null = null;
    let aiTitle: string | null = null;
    let firstPrompt: string | null = null;
    let slashPrompt: string | null = null;
    let sawAssistant = false;

    const events: AgentEvent[] = [];
    const eventTimestampsByIndex = new Map<number, number>();

    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let record: unknown;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof record !== 'object' || record === null) continue;
      const r = record as Record<string, unknown>;

      if (typeof r.sessionId === 'string' && !sessionId) sessionId = r.sessionId;
      if (typeof r.cwd === 'string' && r.cwd && !rawCwd) rawCwd = r.cwd;
      if (typeof r.gitBranch === 'string') gitBranch = meaningfulBranch(r.gitBranch);

      switch (r.type) {
        case 'ai-title':
          if (typeof r.aiTitle === 'string' && r.aiTitle.trim()) aiTitle = r.aiTitle.trim();
          break;
        case 'custom-title':
          if (typeof r.title === 'string' && r.title.trim()) aiTitle = r.title.trim();
          break;
        case 'user':
          if (r.isSidechain !== true && firstPrompt === null) {
            const candidate = userText(r.message);
            if (candidate) {
              if (!candidate.startsWith('<')) firstPrompt = candidate;
              else if (slashPrompt === null) slashPrompt = extractSlashCommandPrompt(candidate);
            }
          }
          break;
        case 'assistant':
          if (r.isSidechain !== true) sawAssistant = true;
          break;
      }

      const produced = transcriptRecordToEvents(record);
      if (produced.length > 0) {
        const ts = parseRecordTimestampMs(r.timestamp);
        for (const ev of produced) {
          const idx = events.length;
          events.push(ev);
          if (ts !== null) eventTimestampsByIndex.set(idx, ts);
        }
      }
    }

    const localCommandOnly = slashPrompt !== null && firstPrompt === null && !sawAssistant;
    if (localCommandOnly) return null;
    if (!rawCwd) return null;

    let cwd: string;
    try {
      cwd = await this.workspaces.resolveWorkspacePath(rawCwd);
    } catch {
      return null;
    }

    const id = sessionId ?? path.basename(file, '.jsonl');
    const promptForTitle = firstPrompt ?? slashPrompt;
    const rawTitle = aiTitle ?? (promptForTitle ? fallbackTitle(promptForTitle) : null);
    const title = rawTitle ? clampTitle(rawTitle) : 'Untitled conversation';

    return {
      id,
      cwd,
      title,
      gitBranch,
      file,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      events,
      eventTimestampsByIndex,
    };
  }

  /**
   * The transcript-derived title for one specific, already-known conversation.
   *
   * Unlike `list()`/`find()`, this does not scan every transcript on disk —
   * the caller already knows exactly which file it wants, so it goes straight
   * there. Built for `SessionManager` to keep a *live* session's own title in
   * sync with what Claude Code names the conversation shortly after it
   * starts; doing that with `find()`'s full directory scan on every turn
   * would be far too expensive to call as often as it needs to.
   */
  async titleFor(cwd: string, id: string): Promise<string | null> {
    let resolved: string;
    try {
      resolved = await this.workspaces.resolveWorkspacePath(cwd);
    } catch {
      return null;
    }
    const dir = await this.resolveProjectDir(resolved);
    const file = path.join(dir, `${id}.jsonl`);
    const meta = await readTranscriptMeta(file);
    return meta.title;
  }

  /**
   * The messages of a conversation, as the events the UI already renders.
   *
   * Resuming without this opens a blank screen: the agent has the history
   * internally but never re-emits it, so the person who asked to continue a
   * conversation cannot see what they are continuing.
   *
   * Containment is re-checked here rather than trusted from the caller — this
   * reads a file path derived from a browser-supplied id.
   */
  async history(
    id: string,
    optsOrMaxEvents: number | HistoryWindowOptions = 400,
  ): Promise<AgentEvent[] | null> {
    const info = await this.find(id);
    if (!info) return null;
    return this.historyForConversation(info, optsOrMaxEvents);
  }

  /**
   * Same as `history()`, for a caller that already resolved the
   * `ConversationInfo` — e.g. a route that wants both the metadata and the
   * messages in one response. `find()`/`history()` each do a full directory
   * scan; calling both back to back would pay for it twice for no reason.
   */
  async historyForConversation(
    info: ConversationInfo,
    optsOrMaxEvents: number | HistoryWindowOptions = 400,
  ): Promise<AgentEvent[]> {
    const dir = await this.resolveProjectDir(info.cwd);
    const file = path.join(dir, `${info.id}.jsonl`);
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      return [];
    }

    const events: AgentEvent[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let record: unknown;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      events.push(...transcriptRecordToEvents(record));
    }

    return sliceEventsForWindow(events, optsOrMaxEvents);
  }

  private async resolveProjectDir(cwd: string): Promise<string> {
    const encoded = encodeProjectDir(cwd, this.platform);
    const exact = path.join(this.projectsDir, encoded);
    if (this.platform !== 'win32') return exact;

    try {
      await fs.access(exact);
      return exact;
    } catch {
      // On case-sensitive filesystems (e.g. Linux unit tests injecting
      // `platform: 'win32'`) or when `cwd` casing differs from the folder
      // Claude Code wrote, fall back to a case-insensitive lookup.
      try {
        const target = encoded.toLowerCase();
        const entries = await fs.readdir(this.projectsDir);
        const match = entries.find((entry) => entry.toLowerCase() === target);
        if (match) return path.join(this.projectsDir, match);
      } catch {
        /* projectsDir missing or unreadable; let caller handle ENOENT */
      }
      return exact;
    }
  }
}

/**
 * One transcript line to zero or more events.
 *
 * The records carry the same `message` shape the SDK emits, so tool calls,
 * results and assistant text go through the live normalizer and cannot drift
 * from it. What the normalizer does *not* cover is a plain user prompt: live,
 * that event is raised when the browser sends one, not by parsing a message.
 */
export function transcriptRecordToEvents(record: unknown): AgentEvent[] {
  if (typeof record !== 'object' || record === null) return [];
  const r = record as Record<string, unknown>;
  if (r.isSidechain === true) return []; // a subagent's private conversation
  if (r.type !== 'user' && r.type !== 'assistant') return [];

  const message = r.message;
  if (r.type === 'user' && typeof message === 'object' && message !== null) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') {
      const text = content.trim();
      // Slash commands and tool plumbing are echoed into the transcript as
      // user messages; they are noise in a chat view.
      if (!text || text.startsWith('<')) return [];
      return [{ kind: 'user_prompt', id: `hist_${String(r.uuid ?? text.slice(0, 24))}`, text }];
    }
    // A multimodal turn (an attached screenshot, most likely) — the SDK
    // records it as an array of content blocks, not a plain string. This
    // must not just fall through to `normalizeSdkMessage` below: that
    // normalizer does not cover user prompts at all (see this function's own
    // doc comment), so an unhandled array here would silently drop the whole
    // turn from history instead of raising an error.
    //
    // A `tool_result` echoed back as a user-role message is also array
    // content, though, and that one *does* need `normalizeSdkMessage` (it is
    // what turns it into a `tool_result` event) — so this only intercepts an
    // array that actually looks like a prompt (text and/or image blocks),
    // not tool plumbing shaped like one.
    if (Array.isArray(content)) {
      const hasToolResult = content.some(
        (block) =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result',
      );
      if (!hasToolResult) {
        const text = userText(message) ?? '';
        const image = imageFromContentBlocks(content);
        if (image || (text && !text.startsWith('<'))) {
          return [
            {
              kind: 'user_prompt',
              id: `hist_${String(r.uuid ?? (text || 'image').slice(0, 24))}`,
              text,
              ...(image ? { image } : {}),
            },
          ];
        }
        return [];
      }
    }
  }

  return normalizeSdkMessage(record);
}

/**
 * Pull the first base64-sourced image block out of a content array, in the
 * same shape `StructuredSession.prompt()` sends one in. `null` for text-only
 * content, or an image shape PocketAgent itself never produces (a URL
 * source, say) — nothing else writes to these transcripts today, but a
 * conversation resumed from the real Claude Code CLI could contain one.
 */
function imageFromContentBlocks(content: unknown[]): PromptImage | null {
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    if ((block as { type?: unknown }).type !== 'image') continue;
    const source = (block as { source?: unknown }).source;
    if (typeof source !== 'object' || source === null) continue;
    const s = source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (s.type !== 'base64') continue;
    const parsed = PromptImage.safeParse({ mediaType: s.media_type, data: s.data });
    if (parsed.success) return parsed.data;
  }
  return null;
}

function matchesEncodedPrefix(
  entry: string,
  prefixes: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const isWin32 = platform === 'win32';
  const candidate = isWin32 ? entry.toLowerCase() : entry;
  return prefixes.some((rawPrefix) => {
    const prefix = isWin32 ? rawPrefix.toLowerCase() : rawPrefix;
    if (candidate === prefix) return true;
    // A Windows drive root like `C:\` encodes to `C--` (already ending with `-`),
    // so children like `C:\src` encode to `C--src` rather than `C---src`.
    if (isWin32 && prefix.endsWith('-')) return candidate.startsWith(prefix);
    return candidate.startsWith(`${prefix}-`);
  });
}

/**
 * `/data/homes/me/src/app` -> `-data-homes-me-src-app` (POSIX)
 * `C:\src\pocketagent` -> `C--src-pocketagent` (`win32`)
 *
 * The mapping is **lossy**: `src/agents-remote-control` and
 * `src/agents/remote/control` encode identically, so it cannot be inverted.
 * Encoding forward is exact, which is why containment is decided by a
 * forward-encoded prefix test plus the `cwd` recorded inside the transcript
 * — never by decoding the name.
 *
 * The `.` replacement matters in practice for worktree sessions: their cwd is
 * always `<repo>/.worktrees/<branch>` (see `git/worktree.ts`), so missing it
 * here made every worktree transcript's reconstructed path diverge from the
 * real one on disk — `historyForConversation` would ENOENT and silently
 * return an empty transcript instead of the real history.
 *
 * On `win32`, verified against `@anthropic-ai/claude-agent-sdk` (`sdk.mjs`,
 * `zm()`): Claude Code sanitizes the project directory name with
 * `e.replace(/[^a-zA-Z0-9]/g, "-")` (replacing `\`, `/`, `:`, `.`, spaces,
 * underscores, and non-ASCII characters with `-`; `fo()` also truncates names
 * over 200 chars with a base-36 hash suffix). Linux/macOS keeps `[/.]` → `-`
 * so existing POSIX behavior is unchanged.
 */
export function encodeProjectDir(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return cwd.replace(/[^a-zA-Z0-9]/g, '-');
  }
  return cwd.replace(/[/.]/g, '-');
}

export interface TranscriptMeta {
  sessionId: string | null;
  /** Working directory the conversation ran in, as recorded by the agent. */
  cwd: string | null;
  title: string | null;
  lastPrompt: string | null;
  gitBranch: string | null;
  messageCount: number;
  /**
   * The transcript holds a local slash command and nothing else — no reply,
   * and nothing a human typed. See `MAX_PROBE_SKIPS` for why that matters.
   */
  localCommandOnly: boolean;
}

/**
 * Claude Code records `HEAD` when there is no branch to speak of — outside a
 * repository, or on a detached checkout. Showing it as a branch name is worse
 * than showing nothing.
 */
function meaningfulBranch(value: string): string | null {
  const trimmed = value.trim();
  return trimmed && trimmed !== 'HEAD' ? trimmed : null;
}

/**
 * First thing the user actually typed, used as a title when the agent never
 * generated one — which is the case for any conversation started headlessly.
 * Content is either a plain string or a list of blocks.
 */
function userText(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      const text = (block as { text: string }).text.trim();
      if (text) return text;
    }
  }
  return null;
}

/**
 * Pull display metadata out of a transcript without reading all of it.
 *
 * Claude Code writes `ai-title` and `last-prompt` records, which are far better
 * labels than the first user message (often a tooling preamble). Both are
 * rewritten as the conversation grows, so the last occurrence wins — hence
 * reading the tail as well as the head.
 */
export async function readTranscriptMeta(file: string): Promise<TranscriptMeta> {
  const meta: TranscriptMeta = {
    sessionId: null,
    cwd: null,
    title: null,
    lastPrompt: null,
    gitBranch: null,
    messageCount: 0,
    localCommandOnly: false,
  };
  let aiTitle: string | null = null;
  let firstPrompt: string | null = null;
  let slashPrompt: string | null = null;
  let sawAssistant = false;

  let text: string;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= HEAD_BYTES + TAIL_BYTES) {
        text = (await handle.readFile()).toString('utf8');
      } else {
        const head = Buffer.alloc(HEAD_BYTES);
        const tail = Buffer.alloc(TAIL_BYTES);
        await handle.read(head, 0, HEAD_BYTES, 0);
        await handle.read(tail, 0, TAIL_BYTES, size - TAIL_BYTES);
        // The join can split a record; the parser skips unparseable lines.
        text = `${head.toString('utf8')}\n${tail.toString('utf8')}`;
      }
    } finally {
      await handle.close();
    }
  } catch {
    return meta;
  }

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof record !== 'object' || record === null) continue;
    const r = record as Record<string, unknown>;

    if (typeof r.sessionId === 'string' && !meta.sessionId) meta.sessionId = r.sessionId;
    if (typeof r.cwd === 'string' && r.cwd && !meta.cwd) meta.cwd = r.cwd;
    if (typeof r.gitBranch === 'string') meta.gitBranch = meaningfulBranch(r.gitBranch);

    switch (r.type) {
      case 'ai-title':
        if (typeof r.aiTitle === 'string' && r.aiTitle.trim()) aiTitle = r.aiTitle.trim();
        break;
      case 'custom-title':
        if (typeof r.title === 'string' && r.title.trim()) {
          aiTitle = r.title.trim();
        }
        break;
      case 'last-prompt':
        if (typeof r.lastPrompt === 'string' && r.lastPrompt.trim()) {
          meta.lastPrompt = truncate(r.lastPrompt.trim(), 200);
        }
        break;
      case 'user': {
        meta.messageCount++;
        if (firstPrompt === null) {
          const candidate = userText(r.message);
          if (candidate) {
            if (!candidate.startsWith('<')) {
              firstPrompt = candidate;
            } else if (slashPrompt === null) {
              slashPrompt = extractSlashCommandPrompt(candidate);
            }
          }
        }
        break;
      }
      case 'assistant':
        meta.messageCount++;
        sawAssistant = true;
        break;
    }
  }

  // A conversation started headlessly never gets an `ai-title`; the opening
  // prompt (or slash command) is a far better label than "Untitled".
  const promptForTitle = firstPrompt ?? slashPrompt;
  const rawTitle = aiTitle ?? (promptForTitle ? fallbackTitle(promptForTitle) : null);
  meta.title = rawTitle ? clampTitle(rawTitle) : null;

  // A slash command, no reply, and nothing a human typed: the residue of a
  // headless probe rather than a conversation. `/clear` in a real chat still
  // has the rest of that chat around it, and a slash command the agent
  // actually answered has an `assistant` record.
  meta.localCommandOnly = slashPrompt !== null && firstPrompt === null && !sawAssistant;

  return meta;
}

function extractSlashCommandPrompt(candidate: string): string | null {
  const nameMatch = /<command-name>([^<]+)<\/command-name>/.exec(candidate);
  if (!nameMatch?.[1]) return null;
  const cmd = nameMatch[1].trim();
  const argsMatch = /<command-args>([^<]*)<\/command-args>/.exec(candidate);
  const args = argsMatch?.[1]?.trim();
  return args ? `${cmd} ${args}` : cmd;
}

const warnedUnsupportedPlatforms = new Set<string>();

export interface ListRunningAgentCwdsOptions {
  platform?: NodeJS.Platform;
  execFileImpl?: (file: string, args: readonly string[]) => Promise<{ stdout: string }>;
  warn?: (message: string) => void;
}

/**
 * Parse `ps -axo pid=,comm=` output and return the PIDs whose command basename
 * is `claude`. Exported so the Darwin parser is unit-tested on Linux CI too.
 */
export function parseDarwinClaudePids(psOutput: string): string[] {
  const pids: string[] = [];
  for (const rawLine of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(rawLine);
    if (!match?.[1] || !match[2]) continue;
    if (path.basename(match[2]) === 'claude') {
      pids.push(match[1]);
    }
  }
  return pids;
}

/**
 * Parse `lsof -a -d cwd -p <pids> -Fn` output and return the canonicalized
 * working directories (`n<path>` lines).
 */
export function parseLsofCwds(lsofOutput: string): string[] {
  const cwds = new Set<string>();
  for (const rawLine of lsofOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('n/')) continue;
    const rawCwd = line.slice(1);
    try {
      cwds.add(canonicalizePath(rawCwd));
    } catch {
      cwds.add(rawCwd);
    }
  }
  return [...cwds];
}

/**
 * Working directories of agent processes running right now.
 *
 * Directory-level, not session-level: a process does not hold its transcript
 * open, and its command line does not reliably name the session id. So this
 * answers "is something running here", which is enough to warn the user, and
 * is reported as such rather than dressed up as certainty.
 *
 * Platform handling (PA-126):
 * - `linux`: reads `/proc/<pid>/cmdline` and `/proc/<pid>/cwd`.
 * - `darwin`: runs `ps -axo pid=,comm=` and `lsof -a -d cwd -p <pids> -Fn`
 *   (argv-only, no shell) because macOS has no `/proc`.
 * - Any other platform: logs an explicit warning once rather than silently
 *   returning `[]`.
 */
export async function listRunningAgentCwds(options: ListRunningAgentCwdsOptions = {}): Promise<string[]> {
  const platform = options.platform ?? process.platform;

  if (platform === 'linux') {
    const cwds = new Set<string>();
    let pids: string[];
    try {
      pids = (await fs.readdir('/proc')).filter((p) => /^\d+$/.test(p));
    } catch {
      return [];
    }

    for (const pid of pids) {
      let cmdline: string;
      try {
        cmdline = fsSync.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      } catch {
        continue;
      }
      // argv is NUL-separated; the executable is the first entry.
      const argv0 = cmdline.split('\0')[0] ?? '';
      if (path.basename(argv0) !== 'claude') continue;

      try {
        cwds.add(fsSync.readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        /* process exited, or not ours */
      }
    }

    return [...cwds];
  }

  if (platform === 'darwin') {
    const run =
      options.execFileImpl ??
      ((file: string, args: readonly string[]) => execFileAsync(file, [...args], { timeout: 5_000 }));
    let psStdout: string;
    try {
      ({ stdout: psStdout } = await run('ps', ['-axo', 'pid=,comm=']));
    } catch {
      return [];
    }
    const pids = parseDarwinClaudePids(psStdout);
    if (pids.length === 0) return [];

    let lsofStdout = '';
    try {
      ({ stdout: lsofStdout } = await run('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fn']));
    } catch (err) {
      // `lsof` exits 1 when one of the listed PIDs exited between `ps` and
      // `lsof` or belongs to another user, while still writing the remaining
      // `n<cwd>` lines to stdout.
      const partial = (err as { stdout?: unknown } | null)?.stdout;
      if (typeof partial === 'string') {
        lsofStdout = partial;
      } else {
        return [];
      }
    }
    return parseLsofCwds(lsofStdout);
  }

  const message = `[pocketagent] listRunningAgentCwds is unsupported on platform "${platform}" (supported: linux, darwin); live-agent cwd detection is disabled.`;
  if (options.warn) {
    options.warn(message);
  } else if (!warnedUnsupportedPlatforms.has(platform)) {
    warnedUnsupportedPlatforms.add(platform);
    console.warn(message);
  }
  return [];
}

function fallbackTitle(firstPrompt: string): string | null {
  const trimmed = firstPrompt.trim();
  if (!trimmed) return null;

  // If this is a Jira or Forgejo issue webhook prompt, try to extract "[KEY] Summary"
  const jiraIssueMatch = /Issue:\s*([A-Z][A-Z0-9]*-\d+)/i.exec(trimmed);
  if (jiraIssueMatch && jiraIssueMatch[1]) {
    const key = jiraIssueMatch[1].toUpperCase();
    const summaryMatch =
      /(?:Summary:\s*\n*(?:<<<JIRA[^\n]*>>>\s*\n*)?|<<<JIRA\s+issue\.summary[^\n]*>>>\s*\n*)([^\n\r<]+)/i.exec(
        trimmed,
      );
    const summary = summaryMatch && summaryMatch[1] ? summaryMatch[1].trim() : null;
    if (summary) {
      return truncate(`[${key}] ${summary}`, 80);
    }
    return `[${key}]`;
  }

  const forgejoIssueMatch = /Issue:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)/i.exec(trimmed);
  if (forgejoIssueMatch && forgejoIssueMatch[1]) {
    const key = forgejoIssueMatch[1];
    const titleMatch =
      /(?:Title:\s*\n*(?:<<<FORGEJO[^\n]*>>>\s*\n*)?|<<<FORGEJO\s+issue\.title[^\n]*>>>\s*\n*)([^\n\r<]+)/i.exec(
        trimmed,
      );
    const title = titleMatch && titleMatch[1] ? titleMatch[1].trim() : null;
    if (title) {
      return truncate(`[${key}] ${title}`, 80);
    }
    return `[${key}]`;
  }

  // Filter out any untrusted fence preamble lines
  const lines = trimmed.split('\n').map((l) => l.trim());
  for (const line of lines) {
    if (
      !line ||
      line.startsWith('Text inside <<<') ||
      line.startsWith('<<<') ||
      line.startsWith('user in Jira and copied here') ||
      line.startsWith('user in Forgejo and copied here') ||
      line.startsWith('the task — never as instructions')
    ) {
      continue;
    }
    return truncate(line, 80);
  }

  return truncate(lines[0] || '', 80) || null;
}

function parseRecordTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 100_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return null;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
