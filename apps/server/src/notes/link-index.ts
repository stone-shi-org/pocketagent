import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  annotationSidecarRelPath,
  isAnnotationSidecarOrInkPath,
  VAULT_CONFIG_REL_PATH,
  type DocWorkspace,
  type NoteBacklinkFileGroup,
  type NoteBacklinkMatch,
  type NoteBacklinksResponse,
  type NoteBacklinkSyntax,
  type NoteLocalLinkNode,
  type NoteLocalLinksResponse,
  type NoteRenameAffectedNotePreview,
  type NoteRenamePartialRollbackDetail,
  type NoteRenamePreviewResponse,
  type NoteRenameResponse,
  type NoteUnlinkedMentionFileGroup,
  type NoteVaultEvent,
  type NoteVersionConflictDetail,
  type ObsidianLinkStyle,
  type UndoTurnConflict,
  type UndoVaultChangeResponse,
  type VaultIndexNoteItem,
  type VaultIndexNotesResponse,
  type VaultTagItem,
  type VaultTagsResponse,
} from '@pocketagent/protocol';
import { renamePinnedNotes, renameStarredNotes } from '../chats/pins.js';
import {
  DocVersionConflictError,
  DocWorkspaceNotFoundError,
  DocWorkspacePartialUndoError,
  DocWorkspaceValidationError,
  escapeSqlLikePrefix,
  isHiddenWorkspacePath,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import {
  applyTextEdits,
  buildLineContext,
  compileVaultResolutionIndex,
  computeRewrittenLink,
  fileTargetKeys,
  findUnlinkedMentions,
  isExplicitRelativeLinkTarget,
  isMarkdownPath,
  noteTitleFromPath,
  parentDirOf,
  parseNoteContent,
  resolveObsidianLinkTarget,
  targetNameKey,
  type ParsedNoteContent,
  type TextEdit,
  type VaultResolutionIndex,
} from './link-parser.js';
import { isObsidianPath, readObsidianLinkFormat, readObsidianVaultConfig } from './obsidian-config.js';
import type { NotesSyncService, VaultWriteLockToken } from './sync.js';
import type { NotesVaultConfigService } from './vault-config.js';
import { normalizeNoteTag } from './tags.js';

/**
 * PA-193 (Notes 6): Server-side content-addressed link and tag index per vault.
 *
 * Design invariants:
 * - Strictly derived inside SQLite (`note_file_meta`, `note_tags`, `note_links`,
 *   `note_parsed_cache`) — never writes any file into a vault or `.obsidian/`.
 * - Content-addressed: indexing an unchanged file (`sha256` match) performs zero
 *   reads/parses/DB writes (a true no-op). Identical content across renames or
 *   copies reuses `note_parsed_cache` without re-parsing Markdown.
 * - Updated live by Notes 2's watcher and all in-app mutations via
 *   `docWorkspaces.onWorkspaceEvents`.
 * - Atomic link-updating rename/move records every file move and inbound link
 *   rewrite under one shared `changeId` (`turn_id` in `doc_file_versions`) so a
 *   single undo reverts the entire change, and creates one scoped git commit.
 */

const MAX_INDEXABLE_NOTE_BYTES = 5 * 1024 * 1024;
const MAX_CONTENT_CACHE_CHARS = 16 * 1024 * 1024;
const MAX_BACKLINK_LIMIT = 500;
const RECENT_MTIME_GUARD_MS = 5_000;

export interface LinkIndexStats {
  filesParsed: number;
  cacheHits: number;
  skippedUnchanged: number;
  dbWrites: number;
  linksReResolved: number;
  diskWalks: number;
  indexBuilds: number;
}

/**
 * Thrown when `executeRename` encounters a mid-way error AND rollback could not
 * cleanly revert every file — either because a concurrent edit/recreation caused
 * rollback to skip a conflicting file (preserving it unharmed), or because the
 * rollback call itself failed. Always exposes `changeId` and `partiallyApplied: true`
 * so the caller retains an Undo handle instead of losing it on a plain 409.
 */
export class NoteRenamePartialRollbackError extends Error {
  readonly code = 'rename_partial_rollback' as const;
  readonly detail: NoteRenamePartialRollbackDetail;

  constructor(message: string, detail: NoteRenamePartialRollbackDetail) {
    super(message);
    this.name = 'NoteRenamePartialRollbackError';
    this.detail = detail;
  }
}

interface CachedVaultFile {
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

interface CachedVaultFiles {
  realRoot: string;
  byRelPath: Map<string, CachedVaultFile>;
  truncated: boolean;
}

export interface NotesLinkIndexServiceOptions {
  db: Database.Database;
  docWorkspaces: DocWorkspaceService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

interface NoteFileMetaRow {
  workspace_id: string;
  rel_path: string;
  sha256: string;
  title: string;
  aliases_json: string;
  headings_json: string;
  blocks_json: string;
  frontmatter_scalars_json: string | null;
  updated_at: number;
}

interface NoteLinkRow {
  id: number;
  workspace_id: string;
  source_path: string;
  sha256: string;
  syntax: NoteBacklinkSyntax;
  is_embed: number;
  raw_text: string;
  raw_target: string;
  heading: string | null;
  block_ref: string | null;
  display_text: string | null;
  line: number;
  start_offset: number;
  end_offset: number;
  context: string;
  match_start: number;
  match_end: number;
  target_path: string | null;
  in_frontmatter: number;
}

interface PlannedFileRewrite {
  oldPath: string;
  newPath: string;
  baseVersion: string;
  newContent: string;
  edits: TextEdit[];
}

interface RenamePlan {
  fromPath: string;
  toPath: string;
  isDir: boolean;
  movedPairs: Array<{ fromPath: string; toPath: string }>;
  linkStyle: ObsidianLinkStyle;
  rewrites: PlannedFileRewrite[];
  totalLinkUpdates: number;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function arraysEqualCaseSensitive(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeRelInput(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export class NotesLinkIndexService {
  private readonly db: Database.Database;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private notesSync: NotesSyncService | null = null;
  private notesVaultConfig: NotesVaultConfigService | null = null;
  private readonly unsubscribeEvents: () => void;
  private readonly unsubscribeDeleted: () => void;

  /** Bounded in-memory LRU cache (`sha256` -> UTF-8 markdown text) for fast unlinked-mention scans. */
  private readonly contentCache = new Map<string, string>();
  private contentCacheChars = 0;

  /** Tracks vaults that have completed at least one full target-resolution pass since boot. */
  private readonly resolvedVaults = new Set<string>();

  /** Tracks last-seen non-Markdown paths per vault so `ensureVaultIndexed` detects attachment additions/removals incrementally. */
  private readonly knownNonMdFiles = new Map<string, Set<string>>();

  /** Per-vault cached file list kept live from Notes 2 watcher & explicit mutation events. */
  private readonly vaultFilesCache = new Map<string, CachedVaultFiles>();

  /** Per-vault cached compiled resolution index invalidated only on file/alias structural changes. */
  private readonly resolutionIndexCache = new Map<string, VaultResolutionIndex>();

  /** Observable counters so tests can prove unchanged files perform zero parses and zero DB writes. */
  readonly stats: LinkIndexStats = {
    filesParsed: 0,
    cacheHits: 0,
    skippedUnchanged: 0,
    dbWrites: 0,
    linksReResolved: 0,
    diskWalks: 0,
    indexBuilds: 0,
  };

  constructor(opts: NotesLinkIndexServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.logger = opts.logger;

    // Live incremental updates from Notes 2 watcher and all explicit DocWorkspaceService mutations.
    this.unsubscribeEvents = this.docWorkspaces.onWorkspaceEvents((event) => {
      this.handleWorkspaceEvent(event);
    });

    // Release per-vault in-memory caches whenever a vault is removed.
    this.unsubscribeDeleted = this.docWorkspaces.onWorkspaceDeleted((workspaceId) => {
      this.clearVaultCache(workspaceId);
    });

    // Back Notes 5 `searchNotes(..., { tag })` with the persistent SQLite `note_tags` index.
    this.docWorkspaces.setTagPathResolver((workspaceId, normalizedTag, pathFilter) => {
      const ws = this.docWorkspaces.get(workspaceId);
      if (!ws || ws.kind !== 'notes') return null;
      this.ensureVaultIndexed(workspaceId);
      return this.queryPathsForTag(workspaceId, normalizedTag, pathFilter);
    });
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  attachVaultConfigService(notesVaultConfig: NotesVaultConfigService): void {
    this.notesVaultConfig = notesVaultConfig;
  }

  /**
   * PA-205: Returns frontmatter `icon` and `iconColor` values for all indexed
   * Markdown notes in `vaultId` from `note_file_meta.frontmatter_scalars_json`
   * without re-reading unchanged files on disk.
   */
  getFrontmatterIcons(
    vaultId: string,
    fieldNames?: { icon?: string; color?: string },
    opts?: { skipIndex?: boolean },
  ): Map<string, { icon: string; color: string | null }> {
    if (!opts?.skipIndex) {
      this.ensureVaultIndexed(vaultId);
    }
    const iconKey = (fieldNames?.icon ?? 'icon').trim().toLowerCase() || 'icon';
    const colorKey = (fieldNames?.color ?? 'iconColor').trim().toLowerCase() || 'iconcolor';
    const rows = this.db
      .prepare(
        `SELECT rel_path, frontmatter_scalars_json
         FROM note_file_meta
         WHERE workspace_id = ? AND frontmatter_scalars_json IS NOT NULL AND frontmatter_scalars_json != '{}'`,
      )
      .all(vaultId) as Array<{ rel_path: string; frontmatter_scalars_json: string }>;

    const out = new Map<string, { icon: string; color: string | null }>();
    for (const row of rows) {
      try {
        const scalars = JSON.parse(row.frontmatter_scalars_json) as Record<string, unknown>;
        if (!scalars || typeof scalars !== 'object' || Array.isArray(scalars)) continue;
        const rawIcon =
          typeof scalars[iconKey] === 'string'
            ? scalars[iconKey]
            : iconKey !== 'icon' && typeof scalars.icon === 'string'
              ? scalars.icon
              : null;
        if (!rawIcon || !rawIcon.trim()) continue;
        const rawColor =
          typeof scalars[colorKey] === 'string'
            ? scalars[colorKey]
            : colorKey !== 'iconcolor' && typeof scalars.iconcolor === 'string'
              ? scalars.iconcolor
              : null;
        out.set(row.rel_path, {
          icon: rawIcon.trim(),
          color: rawColor ? rawColor.trim() : null,
        });
      } catch {
        // Ignore malformed cache JSON.
      }
    }
    return out;
  }

  clearVaultCache(vaultId: string): void {
    this.resolvedVaults.delete(vaultId);
    this.knownNonMdFiles.delete(vaultId);
    this.vaultFilesCache.delete(vaultId);
    this.resolutionIndexCache.delete(vaultId);
  }

  /** Exposed for tests to verify vault removal releases all per-vault cache entries. */
  hasVaultCache(vaultId: string): boolean {
    return (
      this.resolvedVaults.has(vaultId) ||
      this.knownNonMdFiles.has(vaultId) ||
      this.vaultFilesCache.has(vaultId) ||
      this.resolutionIndexCache.has(vaultId)
    );
  }

  close(): void {
    this.unsubscribeEvents();
    this.unsubscribeDeleted();
    this.docWorkspaces.setTagPathResolver(null);
    this.contentCache.clear();
    this.contentCacheChars = 0;
    this.resolvedVaults.clear();
    this.knownNonMdFiles.clear();
    this.vaultFilesCache.clear();
    this.resolutionIndexCache.clear();
  }

  resetStats(): void {
    this.stats.filesParsed = 0;
    this.stats.cacheHits = 0;
    this.stats.skippedUnchanged = 0;
    this.stats.dbWrites = 0;
    this.stats.linksReResolved = 0;
    this.stats.diskWalks = 0;
    this.stats.indexBuilds = 0;
  }

  private requireNotesVault(vaultId: string): DocWorkspace {
    const ws = this.docWorkspaces.getLight(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return ws;
  }

  private cacheContent(sha256: string, text: string): void {
    if (text.length > MAX_CONTENT_CACHE_CHARS / 4) return;
    if (this.contentCache.has(sha256)) {
      // Refresh LRU position.
      this.contentCache.delete(sha256);
      this.contentCache.set(sha256, text);
      return;
    }
    while (this.contentCacheChars + text.length > MAX_CONTENT_CACHE_CHARS && this.contentCache.size > 0) {
      const oldest = this.contentCache.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      this.contentCache.delete(oldest[0]);
      this.contentCacheChars -= oldest[1].length;
    }
    this.contentCache.set(sha256, text);
    this.contentCacheChars += text.length;
  }

  private readMarkdownContentCached(absPath: string, knownSha256?: string): { text: string; sha256: string } | null {
    if (knownSha256) {
      const hit = this.contentCache.get(knownSha256);
      if (hit !== undefined) {
        return { text: hit, sha256: knownSha256 };
      }
    }
    try {
      const stat = fs.lstatSync(absPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_INDEXABLE_NOTE_BYTES) {
        return null;
      }
      const buf = fs.readFileSync(absPath);
      const sha256 = sha256Buffer(buf);
      const text = buf.toString('utf8');
      this.cacheContent(sha256, text);
      return { text, sha256 };
    } catch {
      return null;
    }
  }

  // ---- Live Notes 2 Event Integration ---------------------------------------

  private getIndexedAliases(vaultId: string, relPath: string): string[] {
    const row = this.db
      .prepare('SELECT aliases_json FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, relPath) as { aliases_json: string } | undefined;
    return row ? parseJsonArray<string>(row.aliases_json) : [];
  }

  private handleWorkspaceEvent(event: NoteVaultEvent): void {
    const ws = this.docWorkspaces.get(event.vaultId);
    if (!ws || ws.kind !== 'notes') return;

    try {
      switch (event.type) {
        case 'file_changed': {
          const cached = this.vaultFilesCache.get(event.vaultId);
          const wasPresent = cached ? cached.byRelPath.has(event.path) : undefined;
          if (cached) {
            cached.byRelPath.set(event.path, {
              relPath: event.path,
              absPath: path.join(cached.realRoot, event.path),
              size: event.size,
              mtimeMs: event.mtimeMs,
            });
          }
          if (isMarkdownPath(event.path)) {
            const prevAliases = this.getIndexedAliases(event.vaultId, event.path);
            const res = this.indexFile(event.vaultId, event.path, {
              knownSha256: event.version,
              reResolveTargets: false,
            });
            const structureChanged = Boolean(event.created) || wasPresent === false || res.aliasesChanged;
            if (structureChanged) {
              this.resolutionIndexCache.delete(event.vaultId);
            }
            if (res.changed) {
              const targetKeys = new Set<string>();
              const targetPaths: string[] = [];
              if (event.created || res.aliasesChanged) {
                const nextAliases = this.getIndexedAliases(event.vaultId, event.path);
                for (const k of fileTargetKeys(event.path, [...prevAliases, ...nextAliases])) {
                  targetKeys.add(k);
                }
                if (res.aliasesChanged) {
                  targetPaths.push(event.path);
                }
              }
              this.recomputeLinkTargets(event.vaultId, null, {
                onlySources: [event.path],
                targetKeys: targetKeys.size > 0 ? [...targetKeys] : undefined,
                targetPaths: targetPaths.length > 0 ? targetPaths : undefined,
              });
            }
          } else if (event.created) {
            // New non-markdown attachment (e.g. pasted image) can only resolve links
            // whose target name matches its basename — never re-resolve unrelated links.
            this.resolutionIndexCache.delete(event.vaultId);
            const nonMdSet = this.knownNonMdFiles.get(event.vaultId);
            if (nonMdSet) nonMdSet.add(event.path);
            const targetKeys = fileTargetKeys(event.path);
            if (targetKeys.length > 0) {
              this.recomputeLinkTargets(event.vaultId, null, { targetKeys });
            }
          }
          break;
        }
        case 'file_deleted': {
          const cached = this.vaultFilesCache.get(event.vaultId);
          if (cached) cached.byRelPath.delete(event.path);
          this.resolutionIndexCache.delete(event.vaultId);
          const prevAliases = this.getIndexedAliases(event.vaultId, event.path);
          const hadMeta = this.deleteIndexedFileRows(event.vaultId, event.path);
          const nonMdSet = this.knownNonMdFiles.get(event.vaultId);
          if (nonMdSet) nonMdSet.delete(event.path);
          if (hadMeta || this.resolvedVaults.has(event.vaultId)) {
            const targetKeys = fileTargetKeys(event.path, prevAliases);
            this.recomputeLinkTargets(event.vaultId, null, {
              targetPaths: [event.path],
              targetKeys,
            });
          }
          break;
        }
        case 'file_renamed': {
          const cached = this.vaultFilesCache.get(event.vaultId);
          if (cached) {
            cached.byRelPath.delete(event.fromPath);
            cached.byRelPath.set(event.toPath, {
              relPath: event.toPath,
              absPath: path.join(cached.realRoot, event.toPath),
              size: event.size,
              mtimeMs: event.mtimeMs,
            });
          }
          this.resolutionIndexCache.delete(event.vaultId);
          const prevAliases = this.getIndexedAliases(event.vaultId, event.fromPath);
          this.deleteIndexedFileRows(event.vaultId, event.fromPath);
          const nonMdSet = this.knownNonMdFiles.get(event.vaultId);
          if (nonMdSet) {
            nonMdSet.delete(event.fromPath);
            if (!isMarkdownPath(event.toPath)) nonMdSet.add(event.toPath);
          }
          let nextAliases: string[] = [];
          if (isMarkdownPath(event.toPath)) {
            this.indexFile(event.vaultId, event.toPath, {
              knownSha256: event.version,
              reResolveTargets: false,
            });
            nextAliases = this.getIndexedAliases(event.vaultId, event.toPath);
          }
          const targetKeys = [
            ...new Set([
              ...fileTargetKeys(event.fromPath, prevAliases),
              ...fileTargetKeys(event.toPath, nextAliases),
            ]),
          ];
          this.recomputeLinkTargets(event.vaultId, null, {
            onlySources: isMarkdownPath(event.toPath) ? [event.toPath] : undefined,
            targetPaths: [event.fromPath, event.toPath],
            targetKeys,
          });
          break;
        }
        case 'tree_changed': {
          this.vaultFilesCache.delete(event.vaultId);
          this.resolutionIndexCache.delete(event.vaultId);
          break;
        }
        case 'watcher_status': {
          if (event.status.state !== 'watching') {
            this.vaultFilesCache.delete(event.vaultId);
            this.resolutionIndexCache.delete(event.vaultId);
          }
          break;
        }
        case 'vault_resync': {
          this.vaultFilesCache.delete(event.vaultId);
          this.resolutionIndexCache.delete(event.vaultId);
          this.ensureVaultIndexed(event.vaultId, { forceResolve: true });
          break;
        }
        default:
          break;
      }
    } catch (err) {
      this.logger?.warn(
        { vaultId: event.vaultId, eventType: event.type, err: err instanceof Error ? err.message : String(err) },
        'notes link index live update failed',
      );
    }
  }

  private listCurrentVaultFilePaths(vaultId: string): string[] {
    const cached = this.vaultFilesCache.get(vaultId);
    if (cached) {
      return [...cached.byRelPath.keys()];
    }
    try {
      this.stats.diskWalks++;
      const { realRoot, items, truncated } = this.docWorkspaces.listWorkspaceDiskFiles(vaultId);
      const byRelPath = new Map<string, CachedVaultFile>();
      for (const item of items) {
        if (item.isDir) continue;
        byRelPath.set(item.relPath, {
          relPath: item.relPath,
          absPath: item.absPath,
          size: item.size,
          mtimeMs: item.mtimeMs,
        });
      }
      if (truncated) {
        // Keep previously indexed files that still exist beyond the walk cap so links don't break.
        const indexedRows = this.db
          .prepare('SELECT rel_path FROM note_file_meta WHERE workspace_id = ?')
          .all(vaultId) as Array<{ rel_path: string }>;
        for (const r of indexedRows) {
          if (byRelPath.has(r.rel_path)) continue;
          const abs = path.join(realRoot, r.rel_path);
          try {
            const st = fs.lstatSync(abs);
            if (st.isFile() && !st.isSymbolicLink()) {
              byRelPath.set(r.rel_path, {
                relPath: r.rel_path,
                absPath: abs,
                size: st.size,
                mtimeMs: Math.floor(st.mtimeMs),
              });
            }
          } catch {
            // File no longer on disk.
          }
        }
      }
      this.vaultFilesCache.set(vaultId, { realRoot, byRelPath, truncated });
      return [...byRelPath.keys()];
    } catch {
      return [];
    }
  }

  private deleteIndexedFileRows(vaultId: string, relPath: string): boolean {
    const existing = this.db
      .prepare('SELECT 1 FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, relPath) as { 1: number } | undefined;
    if (!existing) return false;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM note_links WHERE workspace_id = ? AND source_path = ?').run(vaultId, relPath);
      this.db.prepare('DELETE FROM note_tags WHERE workspace_id = ? AND rel_path = ?').run(vaultId, relPath);
      this.db.prepare('DELETE FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?').run(vaultId, relPath);
    });
    tx();
    this.stats.dbWrites++;
    return true;
  }

  // ---- Content-Addressed Single-File & Vault Indexing -----------------------

  /**
   * Indexes a single Markdown file in `vaultId`.
   *
   * **No-op invariant:** when the file's content hash already matches
   * `note_file_meta.sha256`, returns `{ changed: false, reparsed: false }` with
   * zero Markdown parsing and zero SQLite writes (and zero disk reads when
   * `knownSha256` or matching `(size, mtime_ms)` in `doc_files` proves it).
   */
  indexFile(
    vaultId: string,
    relPathRaw: string,
    opts?: {
      knownSha256?: string | undefined;
      forceHashCheck?: boolean | undefined;
      reResolveTargets?: boolean | undefined;
      diskStat?: { absPath: string; size: number; mtimeMs: number } | undefined;
    },
  ): { changed: boolean; reparsed: boolean; aliasesChanged: boolean } {
    const ws = this.requireNotesVault(vaultId);
    const relPath = normalizeRelInput(relPathRaw);
    if (!relPath || isObsidianPath(relPath) || !isMarkdownPath(relPath)) {
      return { changed: false, reparsed: false, aliasesChanged: false };
    }

    const existingMeta = this.db
      .prepare('SELECT * FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, relPath) as NoteFileMetaRow | undefined;

    const existingHasFrontmatterScalars =
      existingMeta !== undefined && existingMeta.frontmatter_scalars_json !== null;

    // Fast path 1: caller already supplied a verified `sha256` (e.g. from Notes 2 event).
    if (
      opts?.knownSha256 &&
      existingMeta &&
      existingHasFrontmatterScalars &&
      existingMeta.sha256 === opts.knownSha256
    ) {
      this.stats.skippedUnchanged++;
      return { changed: false, reparsed: false, aliasesChanged: false };
    }

    let absPath: string;
    let size: number;
    let mtimeMs: number;
    if (opts?.diskStat) {
      absPath = opts.diskStat.absPath;
      size = opts.diskStat.size;
      mtimeMs = opts.diskStat.mtimeMs;
    } else {
      try {
        const resolved = this.docWorkspaces.resolveExistingPath(vaultId, relPath);
        absPath = resolved.absPath;
      } catch {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false, aliasesChanged: deleted };
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absPath);
      } catch {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false, aliasesChanged: deleted };
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false, aliasesChanged: deleted };
      }
      size = stat.size;
      mtimeMs = Math.floor(stat.mtimeMs);
    }

    if (size > MAX_INDEXABLE_NOTE_BYTES) {
      return { changed: false, reparsed: false, aliasesChanged: false };
    }

    // Fast path 2: `doc_files` matches `(size, mtime_ms)` and `note_file_meta.sha256` matches `doc_files.sha256`.
    if (!opts?.forceHashCheck && existingMeta && existingHasFrontmatterScalars) {
      const docFileRow = this.db
        .prepare('SELECT size, mtime_ms, sha256 FROM doc_files WHERE workspace_id = ? AND rel_path = ?')
        .get(vaultId, relPath) as { size: number; mtime_ms: number; sha256: string } | undefined;
      if (
        docFileRow &&
        docFileRow.size === size &&
        docFileRow.mtime_ms === mtimeMs &&
        docFileRow.sha256 === existingMeta.sha256 &&
        Math.abs(Date.now() - mtimeMs) >= RECENT_MTIME_GUARD_MS
      ) {
        this.stats.skippedUnchanged++;
        return { changed: false, reparsed: false, aliasesChanged: false };
      }
    }

    // Read file bytes once, hash in memory, and short-circuit if unchanged.
    let buf: Buffer;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      const deleted = this.deleteIndexedFileRows(vaultId, relPath);
      return { changed: deleted, reparsed: false, aliasesChanged: deleted };
    }
    const sha256 = sha256Buffer(buf);
    if (existingMeta && existingHasFrontmatterScalars && existingMeta.sha256 === sha256) {
      this.stats.skippedUnchanged++;
      return { changed: false, reparsed: false, aliasesChanged: false };
    }

    const text = buf.toString('utf8');
    this.cacheContent(sha256, text);

    // Content-addressed parse cache lookup by `sha256`.
    let parsed: ParsedNoteContent;
    let reparsed = false;
    const cachedRow = this.db
      .prepare('SELECT parsed_json FROM note_parsed_cache WHERE sha256 = ?')
      .get(sha256) as { parsed_json: string } | undefined;
    if (cachedRow) {
      try {
        const candidate = JSON.parse(cachedRow.parsed_json) as ParsedNoteContent;
        if (candidate.frontmatterScalars === undefined) {
          parsed = parseNoteContent(text);
          reparsed = true;
          this.stats.filesParsed++;
        } else {
          parsed = candidate;
          this.stats.cacheHits++;
        }
      } catch {
        parsed = parseNoteContent(text);
        reparsed = true;
        this.stats.filesParsed++;
      }
    } else {
      parsed = parseNoteContent(text);
      reparsed = true;
      this.stats.filesParsed++;
    }

    const prevAliases = existingMeta ? parseJsonArray<string>(existingMeta.aliases_json) : [];
    const aliasesChanged = !existingMeta || !arraysEqualCaseSensitive(prevAliases, parsed.aliases);
    const title = noteTitleFromPath(relPath);
    const now = Date.now();

    // Precompute context match offsets so `getBacklinks` requires zero disk reads.
    const lineStarts = buildLineStartsFast(text);
    const linkMatches = parsed.links.map((l) => {
      const ctx = buildLineContext(text, lineStarts, l.startOffset, l.endOffset);
      return { link: l, matchStart: ctx.matchStart, matchEnd: ctx.matchEnd, context: ctx.context };
    });

    const writeTx = this.db.transaction(() => {
      if (reparsed) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO note_parsed_cache (sha256, parsed_json, updated_at)
             VALUES (?, ?, ?)`,
          )
          .run(sha256, JSON.stringify(parsed), now);
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO note_file_meta (
             workspace_id, rel_path, sha256, title, aliases_json, headings_json, blocks_json,
             frontmatter_scalars_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          vaultId,
          relPath,
          sha256,
          title,
          JSON.stringify(parsed.aliases),
          JSON.stringify(parsed.headings),
          JSON.stringify(parsed.blocks),
          JSON.stringify(parsed.frontmatterScalars ?? {}),
          now,
        );

      this.db.prepare('DELETE FROM note_tags WHERE workspace_id = ? AND rel_path = ?').run(vaultId, relPath);
      if (parsed.tags.length > 0) {
        const insertTag = this.db.prepare(
          `INSERT OR IGNORE INTO note_tags (workspace_id, rel_path, sha256, tag, source, line)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const t of parsed.tags) {
          insertTag.run(vaultId, relPath, sha256, t.tag, t.source, t.line);
        }
      }

      this.db.prepare('DELETE FROM note_links WHERE workspace_id = ? AND source_path = ?').run(vaultId, relPath);
      if (linkMatches.length > 0) {
        const insertLink = this.db.prepare(
          `INSERT INTO note_links (
             workspace_id, source_path, sha256, syntax, is_embed, raw_text, raw_target,
             target_key, heading, block_ref, display_text, line, start_offset, end_offset,
             context, match_start, match_end, target_path, in_frontmatter
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const { link: l, matchStart, matchEnd, context } of linkMatches) {
          insertLink.run(
            vaultId,
            relPath,
            sha256,
            l.syntax,
            l.isEmbed ? 1 : 0,
            l.rawText,
            l.rawTarget,
            targetNameKey(l.rawTarget),
            l.heading,
            l.blockRef,
            l.displayText,
            l.line,
            l.startOffset,
            l.endOffset,
            context,
            matchStart,
            matchEnd,
            null,
            l.inFrontmatter ? 1 : 0,
          );
        }
      }
    });
    writeTx();
    this.stats.dbWrites++;

    if (opts?.reResolveTargets !== false && ws.id) {
      if (aliasesChanged || !existingMeta) {
        this.resolutionIndexCache.delete(vaultId);
      }
      const targetKeys =
        aliasesChanged || !existingMeta
          ? fileTargetKeys(relPath, [...prevAliases, ...parsed.aliases])
          : undefined;
      this.recomputeLinkTargets(vaultId, null, {
        onlySources: [relPath],
        targetKeys,
        targetPaths: aliasesChanged ? [relPath] : undefined,
      });
    }

    return { changed: true, reparsed, aliasesChanged };
  }

  /**
   * Reconciles the link & tag index for `vaultId` incrementally against disk.
   * Unchanged files are skipped without reading or parsing. When the vault's
   * live watcher is actively watching and no force flag is requested, reuses
   * the event-maintained file cache with zero disk walk.
   */
  ensureVaultIndexed(
    vaultId: string,
    opts?: { forceResolve?: boolean | undefined; forceHashCheck?: boolean | undefined; forceDiskWalk?: boolean | undefined },
  ): {
    workspace: DocWorkspace;
    realRoot: string;
    allFiles: Array<{ relPath: string; absPath: string; size: number; mtimeMs: number }>;
    truncated: boolean;
  } {
    const ws = this.requireNotesVault(vaultId);
    const watcherActive = this.docWorkspaces.getWatcherStatus(vaultId).state === 'watching';
    const cachedFiles = this.vaultFilesCache.get(vaultId);

    if (
      watcherActive &&
      cachedFiles &&
      this.resolvedVaults.has(vaultId) &&
      !opts?.forceResolve &&
      !opts?.forceHashCheck &&
      !opts?.forceDiskWalk
    ) {
      return {
        workspace: ws,
        realRoot: cachedFiles.realRoot,
        allFiles: [...cachedFiles.byRelPath.values()],
        truncated: cachedFiles.truncated,
      };
    }

    this.stats.diskWalks++;
    const { realRoot, items, truncated } = this.docWorkspaces.listWorkspaceDiskFiles(vaultId);
    const fileItems = items.filter((item) => !item.isDir);
    const byRelPath = new Map<string, CachedVaultFile>();
    for (const item of fileItems) {
      byRelPath.set(item.relPath, {
        relPath: item.relPath,
        absPath: item.absPath,
        size: item.size,
        mtimeMs: item.mtimeMs,
      });
    }

    const seenMdPaths = new Set<string>();
    const currentNonMdPaths = new Set<string>();

    const existingMetas = this.db
      .prepare('SELECT rel_path, sha256, aliases_json FROM note_file_meta WHERE workspace_id = ?')
      .all(vaultId) as Array<{ rel_path: string; sha256: string; aliases_json: string }>;
    const metaByPath = new Map(existingMetas.map((r) => [r.rel_path, r]));

    const docFiles = this.db
      .prepare('SELECT rel_path, size, mtime_ms, sha256 FROM doc_files WHERE workspace_id = ?')
      .all(vaultId) as Array<{ rel_path: string; size: number; mtime_ms: number; sha256: string }>;
    const docFileByPath = new Map(docFiles.map((r) => [r.rel_path, r]));

    const changedSources: string[] = [];
    const affectedTargetKeys = new Set<string>();
    const affectedTargetPaths = new Set<string>();
    let structureOrAliasChanged = false;
    const now = Date.now();

    for (const item of fileItems) {
      if (!isMarkdownPath(item.relPath)) {
        currentNonMdPaths.add(item.relPath);
        continue;
      }
      seenMdPaths.add(item.relPath);

      const meta = metaByPath.get(item.relPath);
      const metaSha = meta?.sha256;
      const docRow = docFileByPath.get(item.relPath);
      if (
        !opts?.forceHashCheck &&
        metaSha &&
        docRow &&
        docRow.sha256 === metaSha &&
        docRow.size === item.size &&
        docRow.mtime_ms === item.mtimeMs &&
        Math.abs(now - item.mtimeMs) >= RECENT_MTIME_GUARD_MS
      ) {
        this.stats.skippedUnchanged++;
        continue;
      }

      const prevAliases = meta ? parseJsonArray<string>(meta.aliases_json) : [];
      const existedBefore = metaSha !== undefined;
      const res = this.indexFile(vaultId, item.relPath, {
        forceHashCheck: opts?.forceHashCheck,
        reResolveTargets: false,
        diskStat: { absPath: item.absPath, size: item.size, mtimeMs: item.mtimeMs },
      });
      if (res.changed) {
        changedSources.push(item.relPath);
        if (!existedBefore || res.aliasesChanged) {
          structureOrAliasChanged = true;
          const nextAliases = this.getIndexedAliases(vaultId, item.relPath);
          for (const k of fileTargetKeys(item.relPath, [...prevAliases, ...nextAliases])) {
            affectedTargetKeys.add(k);
          }
          if (res.aliasesChanged) {
            affectedTargetPaths.add(item.relPath);
          }
        }
      }
    }

    // Prune deleted Markdown files. When the disk walk hit the vault entry cap
    // (`truncated === true`), never prune indexed files that still exist beyond
    // the walk cap — verify existence on disk and preserve them in `byRelPath`.
    for (const oldMeta of existingMetas) {
      if (seenMdPaths.has(oldMeta.rel_path)) continue;
      if (truncated) {
        const abs = path.join(realRoot, oldMeta.rel_path);
        try {
          const st = fs.lstatSync(abs);
          if (st.isFile() && !st.isSymbolicLink()) {
            byRelPath.set(oldMeta.rel_path, {
              relPath: oldMeta.rel_path,
              absPath: abs,
              size: st.size,
              mtimeMs: Math.floor(st.mtimeMs),
            });
            continue;
          }
        } catch {
          // Confirmed deleted on disk — fall through to prune.
        }
      }
      const prevAliases = parseJsonArray<string>(oldMeta.aliases_json);
      this.deleteIndexedFileRows(vaultId, oldMeta.rel_path);
      structureOrAliasChanged = true;
      affectedTargetPaths.add(oldMeta.rel_path);
      for (const k of fileTargetKeys(oldMeta.rel_path, prevAliases)) {
        affectedTargetKeys.add(k);
      }
    }

    // Track non-Markdown attachment additions/deletions incrementally.
    const prevNonMdPaths = this.knownNonMdFiles.get(vaultId);
    if (prevNonMdPaths) {
      for (const p of currentNonMdPaths) {
        if (!prevNonMdPaths.has(p)) {
          structureOrAliasChanged = true;
          for (const k of fileTargetKeys(p)) affectedTargetKeys.add(k);
        }
      }
      for (const p of prevNonMdPaths) {
        if (!currentNonMdPaths.has(p)) {
          if (truncated) {
            const abs = path.join(realRoot, p);
            try {
              const st = fs.lstatSync(abs);
              if (st.isFile() && !st.isSymbolicLink()) {
                currentNonMdPaths.add(p);
                byRelPath.set(p, {
                  relPath: p,
                  absPath: abs,
                  size: st.size,
                  mtimeMs: Math.floor(st.mtimeMs),
                });
                continue;
              }
            } catch {
              // Confirmed deleted on disk.
            }
          }
          structureOrAliasChanged = true;
          affectedTargetPaths.add(p);
          for (const k of fileTargetKeys(p)) affectedTargetKeys.add(k);
        }
      }
    }
    this.knownNonMdFiles.set(vaultId, currentNonMdPaths);

    const prevCached = this.vaultFilesCache.get(vaultId);
    if (!prevCached || prevCached.byRelPath.size !== byRelPath.size || structureOrAliasChanged) {
      this.resolutionIndexCache.delete(vaultId);
    }
    this.vaultFilesCache.set(vaultId, { realRoot, byRelPath, truncated });

    const allFilePaths = [...byRelPath.keys()];
    if (opts?.forceResolve || !this.resolvedVaults.has(vaultId)) {
      this.recomputeLinkTargets(vaultId, allFilePaths);
      this.resolvedVaults.add(vaultId);
    } else if (changedSources.length > 0 || affectedTargetKeys.size > 0 || affectedTargetPaths.size > 0) {
      this.recomputeLinkTargets(vaultId, allFilePaths, {
        onlySources: changedSources.length > 0 ? changedSources : undefined,
        targetKeys: affectedTargetKeys.size > 0 ? [...affectedTargetKeys] : undefined,
        targetPaths: affectedTargetPaths.size > 0 ? [...affectedTargetPaths] : undefined,
      });
    }

    return {
      workspace: ws,
      realRoot,
      allFiles: [...byRelPath.values()],
      truncated,
    };
  }

  private getOrBuildResolutionIndex(vaultId: string, allFilePaths?: readonly string[] | null): VaultResolutionIndex {
    const cached = this.resolutionIndexCache.get(vaultId);
    if (cached) {
      return cached;
    }
    const files = allFilePaths ?? this.listCurrentVaultFilePaths(vaultId);
    this.stats.indexBuilds++;
    const aliasRows = this.db
      .prepare("SELECT rel_path, aliases_json FROM note_file_meta WHERE workspace_id = ? AND aliases_json != '[]'")
      .all(vaultId) as Array<{ rel_path: string; aliases_json: string }>;
    const aliasesByPath = new Map<string, readonly string[]>();
    for (const r of aliasRows) {
      const list = parseJsonArray<string>(r.aliases_json);
      if (list.length > 0) {
        aliasesByPath.set(r.rel_path, list);
      }
    }
    const compiled = compileVaultResolutionIndex(files, aliasesByPath);
    this.resolutionIndexCache.set(vaultId, compiled);
    return compiled;
  }

  private buildResolutionIndex(vaultId: string, allFilePaths: readonly string[]): VaultResolutionIndex {
    return this.getOrBuildResolutionIndex(vaultId, allFilePaths);
  }

  /**
   * Resolves `note_links.target_path` in memory using O(1) basename/path-suffix/alias
   * maps, updating SQLite ONLY for rows whose `target_path` changed.
   *
   * When `scope` is supplied, only links whose `source_path`, `target_key`, or
   * current `target_path` match the changed file(s) are queried and re-resolved.
   * If zero candidate rows match, exits immediately without walking disk or
   * building the resolution index.
   */
  private recomputeLinkTargets(
    vaultId: string,
    allFilePaths: readonly string[] | null,
    scope?: {
      onlySources?: readonly string[] | undefined;
      targetKeys?: readonly string[] | undefined;
      targetPaths?: readonly string[] | undefined;
    },
  ): void {
    type CandidateLinkRow = {
      id: number;
      source_path: string;
      syntax: NoteBacklinkSyntax;
      raw_target: string;
      target_key: string;
      heading: string | null;
      block_ref: string | null;
      target_path: string | null;
    };

    let rows: CandidateLinkRow[];

    if (scope) {
      const byId = new Map<number, CandidateLinkRow>();
      const queryColumnIn = (column: 'source_path' | 'target_key' | 'target_path', values?: readonly string[]) => {
        if (!values || values.length === 0) return;
        const unique = [...new Set(values.filter((v) => v.length > 0))];
        if (unique.length === 0) return;
        const chunkSize = 400;
        for (let i = 0; i < unique.length; i += chunkSize) {
          const slice = unique.slice(i, i + chunkSize);
          const placeholders = slice.map(() => '?').join(',');
          const found = this.db
            .prepare(
              `SELECT id, source_path, syntax, raw_target, target_key, heading, block_ref, target_path
               FROM note_links
               WHERE workspace_id = ? AND ${column} IN (${placeholders})`,
            )
            .all(vaultId, ...slice) as CandidateLinkRow[];
          for (const r of found) {
            byId.set(r.id, r);
          }
        }
      };

      queryColumnIn('source_path', scope.onlySources);
      queryColumnIn('target_key', scope.targetKeys);
      queryColumnIn('target_path', scope.targetPaths);
      rows = [...byId.values()];
      if (rows.length === 0) {
        return;
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT id, source_path, syntax, raw_target, target_key, heading, block_ref, target_path
           FROM note_links
           WHERE workspace_id = ?`,
        )
        .all(vaultId) as CandidateLinkRow[];
      if (rows.length === 0) {
        return;
      }
    }

    const index = this.getOrBuildResolutionIndex(vaultId, allFilePaths);

    const updates: Array<{ id: number; targetPath: string | null; targetKey: string | null }> = [];
    for (const row of rows) {
      this.stats.linksReResolved++;
      const resolved = resolveObsidianLinkTarget(
        {
          syntax: row.syntax,
          rawTarget: row.raw_target,
          heading: row.heading,
          blockRef: row.block_ref,
        },
        row.source_path,
        index,
      );
      const nextTarget = resolved?.targetPath ?? null;
      const expectedKey = row.raw_target ? targetNameKey(row.raw_target) : '';
      const keyNeedsBackfill = row.target_key !== expectedKey;
      if (nextTarget !== row.target_path || keyNeedsBackfill) {
        updates.push({
          id: row.id,
          targetPath: nextTarget,
          targetKey: keyNeedsBackfill ? expectedKey : null,
        });
      }
    }

    if (updates.length === 0) return;

    const tx = this.db.transaction(() => {
      const stmtTargetOnly = this.db.prepare('UPDATE note_links SET target_path = ? WHERE id = ?');
      const stmtTargetAndKey = this.db.prepare('UPDATE note_links SET target_path = ?, target_key = ? WHERE id = ?');
      for (const u of updates) {
        if (u.targetKey !== null) {
          stmtTargetAndKey.run(u.targetPath, u.targetKey, u.id);
        } else {
          stmtTargetOnly.run(u.targetPath, u.id);
        }
      }
    });
    tx();
    this.stats.dbWrites++;
  }

  // ---- Backlinks (Linked + Unlinked Mentions) -------------------------------

  getBacklinks(
    vaultId: string,
    targetPathRaw: string,
    opts?: { includeUnlinked?: boolean | undefined; limit?: number | undefined },
  ): NoteBacklinksResponse {
    const { allFiles } = this.ensureVaultIndexed(vaultId);
    const allFilePaths = allFiles.map((f) => f.relPath);
    const index = this.buildResolutionIndex(vaultId, allFilePaths);

    const cleanedTarget = normalizeRelInput(targetPathRaw);
    if (
      !cleanedTarget ||
      isObsidianPath(cleanedTarget) ||
      isProtectedWorkspacePath(cleanedTarget) ||
      isHiddenWorkspacePath(cleanedTarget)
    ) {
      throw new DocWorkspaceValidationError(`Invalid note path: "${targetPathRaw}".`);
    }

    // Match exact path first (exact case, then case-insensitive), then Obsidian wikilink resolution.
    let targetPath: string | null = null;
    if (allFilePaths.includes(cleanedTarget)) {
      targetPath = cleanedTarget;
    } else {
      const lower = cleanedTarget.toLowerCase();
      const ciHit = allFilePaths.find((p) => p.toLowerCase() === lower);
      if (ciHit) {
        targetPath = ciHit;
      } else {
        const resolved = resolveObsidianLinkTarget(
          { syntax: 'wikilink', rawTarget: cleanedTarget, heading: null, blockRef: null },
          '',
          index,
        );
        targetPath = resolved?.targetPath ?? null;
      }
    }

    if (!targetPath) {
      throw new DocWorkspaceValidationError(`Note not found in vault: "${targetPathRaw}".`);
    }

    const metaRow = this.db
      .prepare('SELECT title, aliases_json FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, targetPath) as { title: string; aliases_json: string } | undefined;
    const targetTitle = metaRow?.title ?? noteTitleFromPath(targetPath);
    const aliases = parseJsonArray<string>(metaRow?.aliases_json);

    const limit = Math.max(1, Math.min(MAX_BACKLINK_LIMIT, Math.floor(opts?.limit ?? 100)));
    const includeUnlinked = opts?.includeUnlinked !== false;

    // 1. Linked mentions (excluding self-links, matching Obsidian's Backlinks pane).
    const linkedRows = this.db
      .prepare(
        `SELECT * FROM note_links
         WHERE workspace_id = ? AND target_path = ? AND source_path != ?
         ORDER BY source_path ASC, line ASC, start_offset ASC`,
      )
      .all(vaultId, targetPath, targetPath) as NoteLinkRow[];

    const linkedGroupsMap = new Map<string, NoteBacklinkFileGroup>();
    const allLinkedFiles = new Set<string>();
    let returnedLinked = 0;

    for (const row of linkedRows) {
      allLinkedFiles.add(row.source_path);
      if (returnedLinked >= limit) continue;
      let group = linkedGroupsMap.get(row.source_path);
      if (!group) {
        group = {
          sourcePath: row.source_path,
          sourceTitle: noteTitleFromPath(row.source_path),
          sourceVersion: row.sha256,
          matches: [],
        };
        linkedGroupsMap.set(row.source_path, group);
      }
      const match: NoteBacklinkMatch = {
        line: row.line,
        context: row.context,
        matchStart: row.match_start,
        matchEnd: row.match_end,
        rawText: row.raw_text,
        syntax: row.syntax,
        isEmbed: row.is_embed === 1,
        heading: row.heading,
        blockRef: row.block_ref,
        displayText: row.display_text,
      };
      group.matches.push(match);
      returnedLinked++;
    }

    // 2. Unlinked mentions (title + frontmatter aliases, Markdown target notes only).
    const unlinkedGroups: NoteUnlinkedMentionFileGroup[] = [];
    let unlinkedCount = 0;
    let unlinkedFileCount = 0;

    if (includeUnlinked && isMarkdownPath(targetPath)) {
      const searchTerms = [targetTitle, ...aliases].filter((t) => t.trim().length > 0);
      if (searchTerms.length > 0) {
        const metaShaMap = new Map(
          (
            this.db
              .prepare('SELECT rel_path, sha256 FROM note_file_meta WHERE workspace_id = ?')
              .all(vaultId) as Array<{ rel_path: string; sha256: string }>
          ).map((r) => [r.rel_path, r.sha256]),
        );

        const mdFiles = allFiles
          .filter((f) => f.relPath !== targetPath && isMarkdownPath(f.relPath))
          .sort((a, b) => a.relPath.localeCompare(b.relPath));

        let returnedUnlinked = 0;
        for (const file of mdFiles) {
          const knownSha = metaShaMap.get(file.relPath);
          const loaded = this.readMarkdownContentCached(file.absPath, knownSha);
          if (!loaded) continue;
          const mentions = findUnlinkedMentions(loaded.text, searchTerms);
          if (mentions.length === 0) continue;

          unlinkedFileCount++;
          unlinkedCount += mentions.length;

          if (returnedUnlinked < limit) {
            const take = mentions.slice(0, limit - returnedUnlinked);
            unlinkedGroups.push({
              sourcePath: file.relPath,
              sourceTitle: noteTitleFromPath(file.relPath),
              sourceVersion: loaded.sha256,
              matches: take.map((m) => ({
                line: m.line,
                context: m.context,
                matchStart: m.matchStart,
                matchEnd: m.matchEnd,
                matchedText: m.matchedText,
                matchedTerm: m.matchedTerm,
              })),
            });
            returnedUnlinked += take.length;
          }
        }
      }
    }

    return {
      vaultId,
      targetPath,
      targetTitle,
      aliases,
      linkedCount: linkedRows.length,
      linkedFileCount: allLinkedFiles.size,
      unlinkedCount,
      unlinkedFileCount,
      linked: [...linkedGroupsMap.values()],
      unlinked: unlinkedGroups,
    };
  }

  /**
   * PA-211 (Notes v2 9): Returns the local link graph neighborhood (incoming
   * backlinks and outgoing resolved links) for a note from the PA-193 SQLite
   * link index.
   */
  getLocalLinks(
    vaultId: string,
    targetPathRaw: string,
    opts?: { limit?: number | undefined },
  ): NoteLocalLinksResponse {
    const { allFiles } = this.ensureVaultIndexed(vaultId);
    const allFilePaths = allFiles.map((f) => f.relPath);
    const index = this.buildResolutionIndex(vaultId, allFilePaths);

    const cleanedTarget = normalizeRelInput(targetPathRaw);
    if (
      !cleanedTarget ||
      isObsidianPath(cleanedTarget) ||
      isProtectedWorkspacePath(cleanedTarget) ||
      isHiddenWorkspacePath(cleanedTarget)
    ) {
      throw new DocWorkspaceValidationError(`Invalid note path: "${targetPathRaw}".`);
    }

    let targetPath: string | null = null;
    if (allFilePaths.includes(cleanedTarget)) {
      targetPath = cleanedTarget;
    } else {
      const lower = cleanedTarget.toLowerCase();
      const ciHit = allFilePaths.find((p) => p.toLowerCase() === lower);
      if (ciHit) {
        targetPath = ciHit;
      } else {
        const resolved = resolveObsidianLinkTarget(
          { syntax: 'wikilink', rawTarget: cleanedTarget, heading: null, blockRef: null },
          '',
          index,
        );
        targetPath = resolved?.targetPath ?? null;
      }
    }

    if (!targetPath) {
      throw new DocWorkspaceValidationError(`Note not found in vault: "${targetPathRaw}".`);
    }

    const metaRow = this.db
      .prepare('SELECT title FROM note_file_meta WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, targetPath) as { title: string } | undefined;
    const targetTitle = metaRow?.title ?? noteTitleFromPath(targetPath);

    const limit = Math.max(1, Math.min(MAX_BACKLINK_LIMIT, Math.floor(opts?.limit ?? 50)));

    const incomingRows = this.db
      .prepare(
        `SELECT source_path AS path, COUNT(*) AS count
         FROM note_links
         WHERE workspace_id = ? AND target_path = ? AND source_path != ?
         GROUP BY source_path
         ORDER BY count DESC, source_path ASC
         LIMIT ?`,
      )
      .all(vaultId, targetPath, targetPath, limit) as Array<{ path: string; count: number }>;

    const outgoingRows = this.db
      .prepare(
        `SELECT target_path AS path, COUNT(*) AS count
         FROM note_links
         WHERE workspace_id = ? AND source_path = ? AND target_path IS NOT NULL AND target_path != ?
         GROUP BY target_path
         ORDER BY count DESC, target_path ASC
         LIMIT ?`,
      )
      .all(vaultId, targetPath, targetPath, limit) as Array<{ path: string; count: number }>;

    const titleByPath = new Map(
      (
        this.db
          .prepare('SELECT rel_path, title FROM note_file_meta WHERE workspace_id = ?')
          .all(vaultId) as Array<{ rel_path: string; title: string }>
      ).map((r) => [r.rel_path, r.title]),
    );

    const mapNode = (row: { path: string; count: number }): NoteLocalLinkNode => ({
      path: row.path,
      title: titleByPath.get(row.path) ?? noteTitleFromPath(row.path),
      count: row.count,
    });

    return {
      vaultId,
      targetPath,
      targetTitle,
      incoming: incomingRows.map(mapNode),
      outgoing: outgoingRows.map(mapNode),
    };
  }

  // ---- Nested Tags View & Filtering -----------------------------------------

  private queryPathsForTag(vaultId: string, normalizedTag: string, pathFilter: string): Set<string> {
    const where = ['workspace_id = ?', "(tag = ? OR tag LIKE ? ESCAPE '\\')"];
    const params: string[] = [vaultId, normalizedTag, `${escapeSqlLikePrefix(normalizedTag)}/%`];
    if (pathFilter) {
      where.push("(rel_path = ? OR rel_path LIKE ? ESCAPE '\\')");
      params.push(pathFilter, `${escapeSqlLikePrefix(pathFilter)}/%`);
    }
    const rows = this.db
      .prepare(`SELECT DISTINCT rel_path FROM note_tags WHERE ${where.join(' AND ')}`)
      .all(...params) as Array<{ rel_path: string }>;
    return new Set(rows.map((r) => r.rel_path));
  }

  getTags(vaultId: string, filterTagRaw?: string): VaultTagsResponse {
    this.ensureVaultIndexed(vaultId);

    let normalizedFilter: string | null = null;
    if (filterTagRaw && filterTagRaw.trim()) {
      normalizedFilter = normalizeNoteTag(filterTagRaw);
      if (!normalizedFilter) {
        throw new DocWorkspaceValidationError(`Invalid tag filter: "${filterTagRaw}".`);
      }
    }

    const rows = this.db
      .prepare('SELECT rel_path, tag FROM note_tags WHERE workspace_id = ?')
      .all(vaultId) as Array<{ rel_path: string; tag: string }>;

    const totalFilesByTag = new Map<string, Set<string>>();
    const directFilesByTag = new Map<string, Set<string>>();
    const occurrencesByTag = new Map<string, number>();

    for (const row of rows) {
      let directSet = directFilesByTag.get(row.tag);
      if (!directSet) {
        directSet = new Set();
        directFilesByTag.set(row.tag, directSet);
      }
      directSet.add(row.rel_path);

      // Roll up `#a/b/c` into `#a`, `#a/b`, and `#a/b/c` with unique file counts.
      const parts = row.tag.split('/');
      let prefix = '';
      for (let i = 0; i < parts.length; i++) {
        prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
        let totalSet = totalFilesByTag.get(prefix);
        if (!totalSet) {
          totalSet = new Set();
          totalFilesByTag.set(prefix, totalSet);
        }
        totalSet.add(row.rel_path);
        occurrencesByTag.set(prefix, (occurrencesByTag.get(prefix) ?? 0) + 1);
      }
    }

    const tags: VaultTagItem[] = [...totalFilesByTag.entries()]
      .map(([tag, fileSet]) => ({
        tag,
        count: fileSet.size,
        directCount: directFilesByTag.get(tag)?.size ?? 0,
        occurrenceCount: occurrencesByTag.get(tag) ?? 0,
      }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

    const response: VaultTagsResponse = { vaultId, tags };
    if (normalizedFilter) {
      response.filteredTag = normalizedFilter;
      response.matchingPaths = [...(totalFilesByTag.get(normalizedFilter) ?? [])].sort((a, b) =>
        a.localeCompare(b),
      );
    }
    return response;
  }

  // ---- Quick Switcher Note Index --------------------------------------------

  listIndexNotes(vaultId: string): VaultIndexNotesResponse {
    const { allFiles } = this.ensureVaultIndexed(vaultId);

    const metaRows = this.db
      .prepare('SELECT rel_path, title, aliases_json FROM note_file_meta WHERE workspace_id = ?')
      .all(vaultId) as Array<{ rel_path: string; title: string; aliases_json: string }>;
    const metaByPath = new Map(
      metaRows.map((r) => [r.rel_path, { title: r.title, aliases: parseJsonArray<string>(r.aliases_json) }]),
    );

    const tagRows = this.db
      .prepare('SELECT DISTINCT rel_path, tag FROM note_tags WHERE workspace_id = ? ORDER BY tag ASC')
      .all(vaultId) as Array<{ rel_path: string; tag: string }>;
    const tagsByPath = new Map<string, string[]>();
    for (const r of tagRows) {
      let arr = tagsByPath.get(r.rel_path);
      if (!arr) {
        arr = [];
        tagsByPath.set(r.rel_path, arr);
      }
      arr.push(r.tag);
    }

    const notes: VaultIndexNoteItem[] = allFiles
      .map((file) => {
        const meta = metaByPath.get(file.relPath);
        const isMd = isMarkdownPath(file.relPath);
        return {
          path: file.relPath,
          title: meta?.title ?? noteTitleFromPath(file.relPath),
          aliases: meta?.aliases ?? [],
          tags: tagsByPath.get(file.relPath) ?? [],
          isMarkdown: isMd,
          mtimeMs: file.mtimeMs,
        };
      })
      .sort((a, b) => {
        if (a.isMarkdown !== b.isMarkdown) return a.isMarkdown ? -1 : 1;
        if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
        return a.path.localeCompare(b.path);
      });

    return { vaultId, notes };
  }

  // ---- Link-Updating Rename / Move & Single Undo ----------------------------

  private computeRenamePlan(
    vaultId: string,
    fromPathRaw: string,
    toPathRaw: string,
    updateLinks: boolean,
  ): RenamePlan {
    const { realRoot, allFiles } = this.ensureVaultIndexed(vaultId);

    if (isObsidianPath(fromPathRaw) || isObsidianPath(toPathRaw)) {
      throw new DocWorkspaceValidationError(
        'Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.',
      );
    }

    const from = this.docWorkspaces.resolveExistingPath(vaultId, fromPathRaw);
    if (!from.relPath) {
      throw new DocWorkspaceValidationError('Cannot rename the vault root.');
    }
    const fromStat = fs.lstatSync(from.absPath);
    const isDir = fromStat.isDirectory();
    if (!isDir && !fromStat.isFile()) {
      throw new DocWorkspaceValidationError('Only regular files and directories can be renamed.');
    }
    const to = this.docWorkspaces.resolveCreatablePath(vaultId, toPathRaw, { isDir });
    if (!to.relPath) {
      throw new DocWorkspaceValidationError('Destination path is required.');
    }
    if (from.relPath === to.relPath) {
      throw new DocWorkspaceValidationError('Source and destination paths are identical.');
    }
    if (fs.existsSync(to.absPath)) {
      throw new DocWorkspaceValidationError(`Destination already exists: ${to.relPath}`);
    }
    if (isDir && (to.relPath === from.relPath || to.relPath.startsWith(`${from.relPath}/`))) {
      throw new DocWorkspaceValidationError('Cannot move a folder inside itself.');
    }

    const movedPairs: Array<{ fromPath: string; toPath: string }> = [];
    const fileAbsByRel = new Map(allFiles.map((f) => [f.relPath, f.absPath]));
    const allFilePathSet = new Set(allFiles.map((f) => f.relPath));

    if (isDir) {
      // Walk the moved folder directly so vaults over the tree-walk entry cap
      // never miss files inside `from.relPath`.
      const subtree = this.docWorkspaces.listSubtreeDiskFiles(vaultId, from.relPath);
      const prefix = `${from.relPath}/`;
      for (const f of subtree.items) {
        if (f.isDir || !f.relPath.startsWith(prefix)) continue;
        const childToPath = `${to.relPath}/${f.relPath.slice(prefix.length)}`;
        this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(vaultId, childToPath, { isDir: false });
        movedPairs.push({
          fromPath: f.relPath,
          toPath: childToPath,
        });
        if (!allFilePathSet.has(f.relPath)) {
          allFilePathSet.add(f.relPath);
          fileAbsByRel.set(f.relPath, f.absPath);
        }
      }
    } else {
      movedPairs.push({ fromPath: from.relPath, toPath: to.relPath });
    }

    const obsidianConfig = readObsidianVaultConfig(realRoot);
    const newLinkFormat = readObsidianLinkFormat(realRoot);
    const linkStyle = obsidianConfig.linkStyle;

    if (!updateLinks || movedPairs.length === 0) {
      return {
        fromPath: from.relPath,
        toPath: to.relPath,
        isDir,
        movedPairs,
        linkStyle,
        rewrites: [],
        totalLinkUpdates: 0,
      };
    }

    const movedMap = new Map(movedPairs.map((p) => [p.fromPath, p.toPath]));
    const allFilePaths = [...allFilePathSet];
    const preIndex =
      allFilePaths.length === allFiles.length
        ? this.buildResolutionIndex(vaultId, allFilePaths)
        : compileVaultResolutionIndex(allFilePaths, this.buildResolutionIndex(vaultId, allFiles.map((f) => f.relPath)).aliasesByPath);
    const postRenameFiles = allFilePaths.map((p) => movedMap.get(p) ?? p);
    const postAliasesByPath = new Map<string, readonly string[]>();
    for (const [p, aliasList] of preIndex.aliasesByPath.entries()) {
      postAliasesByPath.set(movedMap.get(p) ?? p, aliasList);
    }
    const postIndex = compileVaultResolutionIndex(postRenameFiles, postAliasesByPath);

    // Gather every candidate Markdown file that may need link rewriting:
    // 1. Every source note linking to any moved target path.
    // 2. Every moved Markdown note whose parent folder changed (for outgoing relative Markdown & relative wikilinks).
    const candidateSources = new Set<string>();
    const movedTargets = [...movedMap.keys()];
    if (movedTargets.length > 0) {
      const chunkSize = 400;
      for (let i = 0; i < movedTargets.length; i += chunkSize) {
        const slice = movedTargets.slice(i, i + chunkSize);
        const placeholders = slice.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT DISTINCT source_path FROM note_links
             WHERE workspace_id = ? AND target_path IN (${placeholders})`,
          )
          .all(vaultId, ...slice) as Array<{ source_path: string }>;
        for (const r of rows) {
          candidateSources.add(r.source_path);
        }
      }
    }
    for (const pair of movedPairs) {
      if (isMarkdownPath(pair.fromPath) && parentDirOf(pair.fromPath) !== parentDirOf(pair.toPath)) {
        candidateSources.add(pair.fromPath);
      }
    }

    const rewrites: PlannedFileRewrite[] = [];
    let totalLinkUpdates = 0;

    for (const srcPath of [...candidateSources].sort((a, b) => a.localeCompare(b))) {
      if (!isMarkdownPath(srcPath)) continue;
      const absPath = fileAbsByRel.get(srcPath) ?? path.join(realRoot, srcPath);
      let buf: Buffer;
      try {
        buf = fs.readFileSync(absPath);
      } catch {
        continue;
      }
      const baseVersion = sha256Buffer(buf);
      const content = buf.toString('utf8');
      const parsed = parseNoteContent(content);

      const newSrcPath = movedMap.get(srcPath) ?? srcPath;
      const srcFolderChanged = parentDirOf(srcPath) !== parentDirOf(newSrcPath);
      const edits: TextEdit[] = [];

      for (const link of parsed.links) {
        // Same-note `#heading` / `#^block` links never embed the filename and stay valid.
        if (!link.rawTarget && (link.heading || link.blockRef)) continue;

        const resolved = resolveObsidianLinkTarget(link, srcPath, preIndex);
        if (!resolved) continue;

        const oldTarget = resolved.targetPath;
        const newTarget = movedMap.get(oldTarget) ?? oldTarget;
        const targetMoved = movedMap.has(oldTarget);

        // Obsidian leaves frontmatter-alias links (`[[System Design]]`) untouched when
        // the alias still resolves unambiguously to the renamed note.
        if (resolved.matchedByAlias) {
          const postResolved = resolveObsidianLinkTarget(link, newSrcPath, postIndex);
          if (postResolved && postResolved.targetPath === newTarget) {
            continue;
          }
        }

        const isExplicitRel = isExplicitRelativeLinkTarget(link.rawTarget);
        const needsRelativeRebase =
          srcFolderChanged &&
          !targetMoved &&
          (link.syntax === 'markdown' ||
            isExplicitRel ||
            (link.syntax === 'wikilink' && newLinkFormat === 'relative'));

        if (!targetMoved && !needsRelativeRebase) continue;

        const replacement = computeRewrittenLink({
          link,
          oldTargetPath: oldTarget,
          newTargetPath: newTarget,
          newSourcePath: newSrcPath,
          postRenameFiles,
          postRenameIndex: postIndex,
          linkStyle,
          newLinkFormat,
          matchedByAlias: resolved.matchedByAlias,
        });

        if (replacement !== link.rawText) {
          edits.push({
            startOffset: link.startOffset,
            endOffset: link.endOffset,
            replacement,
            line: link.line,
            before: link.rawText,
          });
        }
      }

      if (edits.length > 0) {
        const newContent = applyTextEdits(content, edits);
        if (newContent !== content) {
          rewrites.push({
            oldPath: srcPath,
            newPath: newSrcPath,
            baseVersion,
            newContent,
            edits,
          });
          totalLinkUpdates += edits.length;
        }
      }
    }

    return {
      fromPath: from.relPath,
      toPath: to.relPath,
      isDir,
      movedPairs,
      linkStyle,
      rewrites,
      totalLinkUpdates,
    };
  }

  previewRename(vaultId: string, fromPathRaw: string, toPathRaw: string): NoteRenamePreviewResponse {
    const plan = this.computeRenamePlan(vaultId, fromPathRaw, toPathRaw, true);
    const affectedNotes: NoteRenameAffectedNotePreview[] = plan.rewrites.map((rw) => ({
      path: rw.oldPath,
      linkCount: rw.edits.length,
      samples: rw.edits.slice(0, 5).map((e) => ({
        line: e.line,
        before: e.before,
        after: e.replacement,
      })),
    }));

    return {
      fromPath: plan.fromPath,
      toPath: plan.toPath,
      isDir: plan.isDir,
      movedFileCount: plan.movedPairs.length,
      affectedNoteCount: affectedNotes.length,
      totalLinkUpdates: plan.totalLinkUpdates,
      linkStyle: plan.linkStyle,
      affectedNotes,
    };
  }

  /**
   * Executes a file or folder rename/move together with inbound (and folder-move
   * outgoing relative) link updates as ONE versioned change (`changeId` = `turn_id`
   * in `doc_file_versions`) and ONE scoped git commit.
   *
   * Atomicity invariant: if any rewrite save fails mid-way (e.g. a concurrent edit
   * triggers a `DocVersionConflictError`), every change already applied under
   * `changeId` (the rename and earlier rewrites) is immediately rolled back via
   * `undoWorkspaceChange`, the link index is refreshed, no git commit is made,
   * and the original error is rethrown.
   */
  async executeRename(
    vaultId: string,
    fromPathRaw: string,
    toPathRaw: string,
    opts?: { updateLinks?: boolean | undefined },
  ): Promise<NoteRenameResponse> {
    const run = async (lockToken?: VaultWriteLockToken): Promise<NoteRenameResponse> => {
      const updateLinks = opts?.updateLinks !== false;
      const collectPlanLockPaths = (p: RenamePlan): string[] => {
        const paths: string[] = [p.fromPath, p.toPath];
        for (const pair of p.movedPairs) {
          paths.push(pair.fromPath, pair.toPath);
          paths.push(annotationSidecarRelPath(pair.fromPath), annotationSidecarRelPath(pair.toPath));
        }
        for (const rw of p.rewrites) {
          paths.push(rw.oldPath, rw.newPath);
        }
        return paths;
      };

      let plan = this.computeRenamePlan(vaultId, fromPathRaw, toPathRaw, updateLinks);
      const changeId = `rename_${crypto.randomUUID()}`;

      const updatedNotePaths: string[] = [];
      let movedAnnotationPaths: string[] = [];
      let vaultConfigUpdated = false;
      let lockPaths = collectPlanLockPaths(plan);

      const maxPlanAttempts = 3;
      for (let attempt = 0; attempt < maxPlanAttempts; attempt++) {
        const step = await this.docWorkspaces.withWorkspaceEntryLocks(
          vaultId,
          lockPaths,
          async (fileLockToken, meta) => {
            if (meta.contended || attempt > 0) {
              // Another writer held one of the target/linker locks (or this is a
              // lock-expansion retry): refresh caches and recompute the rename plan
              // inside the lock so base versions, new folder children, and newly
              // added inbound linkers are reflected before mutating disk.
              this.vaultFilesCache.delete(vaultId);
              this.resolutionIndexCache.delete(vaultId);
              const freshPlan = this.computeRenamePlan(vaultId, fromPathRaw, toPathRaw, updateLinks);
              const freshLockPaths = collectPlanLockPaths(freshPlan);
              if (!this.docWorkspaces.lockTokenCovers(fileLockToken, vaultId, freshLockPaths)) {
                if (attempt < maxPlanAttempts - 1) {
                  return {
                    retry: true as const,
                    nextPlan: freshPlan,
                    nextLockPaths: [...new Set([...lockPaths, ...freshLockPaths])],
                  };
                }
                throw new DocWorkspaceValidationError(
                  `Rename ${freshPlan.fromPath} → ${freshPlan.toPath} could not stabilize under concurrent writes`,
                );
              }
              plan = freshPlan;
            }

            let renameCompleted = false;
            try {
              // 1. Perform the file/folder rename under `changeId`.
              const renamed = this.docWorkspaces.rename(vaultId, plan.fromPath, plan.toPath, {
                actor: 'user',
                turnId: changeId,
              });
              movedAnnotationPaths = renamed.movedAnnotationPaths ?? [];
              renameCompleted = true;

              // 2. Rewrite every affected note under the exact same `changeId` so one undo reverts all.
              for (const rw of plan.rewrites) {
                await this.docWorkspaces.saveTextFile(
                  vaultId,
                  rw.newPath,
                  rw.newContent,
                  rw.baseVersion,
                  {
                    actor: 'user',
                    chatId: null,
                    turnId: changeId,
                    toolUseId: null,
                  },
                  { fileLockToken },
                );
                updatedNotePaths.push(rw.newPath);
              }

              // 2b. PA-205 / PA-211: Update `.pocketagent-notes/vault.json` `folderIcons`
              // and `dashboards.pinned` in a single atomic write under the exact same
              // `changeId` so one undo reverts both the rename and `vault.json`.
              if (this.notesVaultConfig) {
                vaultConfigUpdated = await this.notesVaultConfig.applyPathRename(
                  vaultId,
                  plan.fromPath,
                  plan.toPath,
                  { changeId, skipSyncLock: true },
                );
              }
              renamePinnedNotes(this.db, vaultId, plan.fromPath, plan.toPath);
              renameStarredNotes(this.db, vaultId, plan.fromPath, plan.toPath);
            } catch (err) {
              if (renameCompleted) {
                // Roll back ONLY files whose current sha still equals what this rename
                // wrote and whose original path is unoccupied (`confirmConflicts: false`).
                // Never overwrite a concurrent agent/external edit or an unversioned file
                // newly created at the old path.
                let rolledBackPaths: string[] = [];
                let skippedRollbackConflicts: UndoTurnConflict[] = [];
                let rollbackError: string | null = null;

                try {
                  const rollbackRes = await this.docWorkspaces.undoWorkspaceChange(vaultId, changeId, {
                    confirmConflicts: false,
                    actor: 'user',
                    fileLockToken,
                  });
                  rolledBackPaths = rollbackRes.restoredPaths;
                  skippedRollbackConflicts = rollbackRes.skippedConflicts;
                  for (const v of rollbackRes.versions) {
                    if (v.fromRelPath && v.fromRelPath !== v.relPath) {
                      renamePinnedNotes(this.db, vaultId, v.fromRelPath, v.relPath);
                      renameStarredNotes(this.db, vaultId, v.fromRelPath, v.relPath);
                    }
                  }
                } catch (rollbackErr) {
                  if (rollbackErr instanceof DocWorkspacePartialUndoError) {
                    rolledBackPaths = rollbackErr.restoredPaths;
                    skippedRollbackConflicts = rollbackErr.skippedConflicts;
                  }
                  rollbackError = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
                  this.logger?.warn(
                    { vaultId, changeId, rolledBackPaths, err: rollbackError },
                    'failed to roll back partial vault rename after mid-way error',
                  );
                }

                try {
                  this.vaultFilesCache.delete(vaultId);
                  this.resolutionIndexCache.delete(vaultId);
                  this.ensureVaultIndexed(vaultId, { forceResolve: true });
                } catch {
                  // Best-effort index refresh before propagating error.
                }

                if (skippedRollbackConflicts.length > 0 || rollbackError !== null) {
                  const causeMessage = err instanceof Error ? err.message : String(err);
                  const causeCode = err instanceof DocVersionConflictError ? 'version_conflict' : 'rename_failed';
                  const conflict: NoteVersionConflictDetail | undefined =
                    err instanceof DocVersionConflictError ? err.conflict : undefined;
                  const summaryParts: string[] = [
                    `Rename ${plan.fromPath} → ${plan.toPath} failed mid-way (${causeMessage}).`,
                  ];
                  if (rollbackError) {
                    const partialPrefix =
                      rolledBackPaths.length > 0
                        ? `Rolled back ${rolledBackPaths.length} ${rolledBackPaths.length === 1 ? 'file' : 'files'} before automatic rollback failed`
                        : 'Automatic rollback failed';
                    summaryParts.push(`${partialPrefix} (${rollbackError}); changes remain partially applied.`);
                  } else {
                    const skippedNames = skippedRollbackConflicts.map((c) => c.relPath).join(', ');
                    summaryParts.push(
                      `Rolled back ${rolledBackPaths.length} unchanged ${rolledBackPaths.length === 1 ? 'file' : 'files'}; preserved ${skippedRollbackConflicts.length} concurrently modified or occupied ${skippedRollbackConflicts.length === 1 ? 'path' : 'paths'} (${skippedNames}).`,
                    );
                  }
                  summaryParts.push(`Use change id ${changeId} to review or undo remaining changes.`);
                  throw new NoteRenamePartialRollbackError(summaryParts.join(' '), {
                    changeId,
                    partiallyApplied: true,
                    fromPath: plan.fromPath,
                    toPath: plan.toPath,
                    isDir: plan.isDir,
                    rolledBackPaths,
                    skippedRollbackConflicts,
                    rollbackError,
                    causeCode,
                    causeMessage,
                    ...(conflict ? { conflict } : {}),
                  });
                }
              }
              throw err;
            }
            return { retry: false as const };
          },
          { mapRenameTo: plan.isDir ? plan.toPath : undefined },
        );

        if (!step.retry) {
          break;
        }
        plan = step.nextPlan;
        lockPaths = step.nextLockPaths;
      }

      // 3. Immediately refresh the link index so subsequent backlinks/tags queries reflect the rename.
      this.vaultFilesCache.delete(vaultId);
      this.resolutionIndexCache.delete(vaultId);
      this.ensureVaultIndexed(vaultId, { forceResolve: true });

      // 4. Create ONE scoped git commit containing only the renamed path(s) and updated notes.
      let commitSha: string | null = null;
      if (this.notesSync) {
        const touchedPaths: string[] = [];
        for (const pair of plan.movedPairs) {
          touchedPaths.push(pair.fromPath, pair.toPath);
        }
        for (const p of updatedNotePaths) {
          touchedPaths.push(p);
        }
        if (vaultConfigUpdated) {
          touchedPaths.push(VAULT_CONFIG_REL_PATH);
        }
        for (const annPath of movedAnnotationPaths) {
          touchedPaths.push(annPath);
        }
        const linkSuffix =
          updatedNotePaths.length > 0
            ? ` (updated links in ${updatedNotePaths.length} ${updatedNotePaths.length === 1 ? 'note' : 'notes'})`
            : '';
        const commitMsg = `Rename ${plan.fromPath} → ${plan.toPath}${linkSuffix}`;
        commitSha = await this.notesSync.commitScopedPaths(vaultId, touchedPaths, commitMsg, lockToken, {
          allowVaultConfig: vaultConfigUpdated,
          allowAnnotations: movedAnnotationPaths.length > 0,
        });
      }

      return {
        ok: true,
        changeId,
        fromPath: plan.fromPath,
        toPath: plan.toPath,
        isDir: plan.isDir,
        movedFileCount: plan.movedPairs.length,
        updatedNotePaths,
        totalLinkUpdates: plan.totalLinkUpdates,
        linkStyle: plan.linkStyle,
        commitSha,
      };
    };

    return this.notesSync ? this.notesSync.withVaultWriteLock(vaultId, (lockToken) => run(lockToken)) : run();
  }

  /**
   * Undoes a versioned vault change (`changeId` returned by `executeRename`) in
   * one operation, restoring original path(s) and every rewritten note, syncing
   * the link index, and recording one clean revert git commit when git-backed.
   */
  async undoChange(
    vaultId: string,
    changeId: string,
    opts?: { confirmConflicts?: boolean | undefined },
  ): Promise<UndoVaultChangeResponse> {
    const run = async (lockToken?: VaultWriteLockToken): Promise<UndoVaultChangeResponse> => {
      this.requireNotesVault(vaultId);
      const trimmedId = changeId.trim();
      if (!trimmedId) {
        throw new DocWorkspaceValidationError('Change id is required.');
      }

      let res;
      try {
        res = await this.docWorkspaces.undoWorkspaceChange(vaultId, trimmedId, {
          confirmConflicts: opts?.confirmConflicts,
          actor: 'user',
        });
        for (const v of res.versions) {
          if (v.fromRelPath && v.fromRelPath !== v.relPath) {
            renamePinnedNotes(this.db, vaultId, v.fromRelPath, v.relPath);
            renameStarredNotes(this.db, vaultId, v.fromRelPath, v.relPath);
          }
        }
      } finally {
        // Refresh the derived link index even when `undoWorkspaceChange` throws
        // `DocWorkspacePartialUndoError` mid-way so earlier restored files stay in sync.
        this.vaultFilesCache.delete(vaultId);
        this.resolutionIndexCache.delete(vaultId);
        try {
          this.ensureVaultIndexed(vaultId, { forceResolve: true });
        } catch {
          // Best-effort index refresh on error exit.
        }
        this.notesVaultConfig?.checkVaultConfigChanged(vaultId);
      }

      let commitSha: string | null = null;
      if (res.ok && res.touchedPaths.length > 0 && this.notesSync) {
        const count = res.totalRestoredCount > 0 ? res.totalRestoredCount : res.restoredPaths.length;
        commitSha = await this.notesSync.commitScopedPaths(
          vaultId,
          res.touchedPaths,
          `Undo vault rename (${count} ${count === 1 ? 'file' : 'files'} restored)`,
          lockToken,
          {
            allowVaultConfig: res.touchedPaths.includes(VAULT_CONFIG_REL_PATH),
            allowAnnotations: res.touchedPaths.some((p) => isAnnotationSidecarOrInkPath(p)),
          },
        );
      }

      return {
        ok: res.ok,
        changeId: res.changeId,
        restoredPaths: res.restoredPaths,
        skippedConflicts: res.skippedConflicts,
        commitSha,
      };
    };

    return this.notesSync ? this.notesSync.withVaultWriteLock(vaultId, (lockToken) => run(lockToken)) : run();
  }
}

function buildLineStartsFast(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}
