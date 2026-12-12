import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  annotationInkDirRelPath,
  annotationInkStrokeRelPath,
  annotationSidecarRelPath,
  buildAnnotationQuoteExcerpt,
  buildPlainTextIndexFromMarkdown,
  compactExpiredAnnotationTombstones,
  DEFAULT_ANNOTATIONS_LIST_LIMIT,
  generateUlid,
  isAnnotationKind,
  isAnnotationSidecarJsonPath,
  isAnnotationSidecarOrInkPath,
  MAX_ANNOTATION_SIDECAR_BYTES,
  MAX_ANNOTATIONS_LIST_LIMIT,
  MAX_ANNOTATIONS_PER_NOTE,
  MAX_INK_DATA_BYTES,
  NOTE_ANNOTATIONS_DIR,
  NOTE_ANNOTATIONS_SCHEMA_VERSION,
  NoteAnnotationInkData,
  noteRelPathFromSidecarPath,
  normalizeCreateNoteAnnotationInput,
  normalizeUpdateNoteAnnotationInput,
  parseAnnotationSidecarJson,
  reanchorAnnotation,
  serializeAnnotationInkData,
  serializeAnnotationSidecar,
  type BatchUpdateNoteAnnotationsRequest,
  type CreateNoteAnnotationRequest,
  type DocWorkspace,
  type NoteAnnotation,
  type NoteAnnotationDeleteResponse,
  type NoteAnnotationIndexItem,
  type NoteAnnotationKind,
  type NoteAnnotationMutationResponse,
  type NoteAnnotationsAllResponse,
  type NoteAnnotationsBatchMutationResponse,
  type NoteAnnotationsListResponse,
  type NoteAnnotationSidecar,
  type PlainTextIndex,
  type ReanchorStatus,
  type UpdateNoteAnnotationRequest,
} from '@pocketagent/protocol';
import {
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  escapeSqlLikePrefix,
  type AnnotationLifecycleHook,
  type DocMutationActor,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { isContained, type WorkspaceRegistry } from '../workspaces/index.js';
import type { NotesSyncService, VaultWriteLockToken } from './sync.js';

/**
 * PA-281 (Epic PA-280, Notes Annotations 1/5): Personal non-destructive
 * annotation store backed by git-synced vault sidecars:
 * - `<vault>/.annotations/<note relPath>.json`
 * - `<vault>/.annotations/<note relPath>.ink/<annotationId>.json` (5/5)
 *
 * Invariants:
 * - Note Markdown bytes are never modified.
 * - Sidecars are sorted by ULID `id`, 2-space pretty-printed with stable key
 *   order so diffs stay line-local and no-op writes produce zero diff.
 * - Unparseable or newer-`version` sidecars are surfaced as `state: 'invalid'`
 *   and are NEVER overwritten.
 * - Every mutation checks `baseVersion` (sha256 of sidecar or `null` when
 *   absent) under `NotesSyncService.withVaultWriteLock` + per-file mutex,
 *   writes atomically, records a `doc_file_versions` row, updates the derived
 *   SQLite `note_annotation_index`, and emits `annotations_changed`.
 * - Deletions write tombstones (`deleted: true`); tombstones older than 30 days
 *   are compacted out on write.
 */

export type NoteAnnotationsErrorCode =
  | 'bad_request'
  | 'unsupported_kind'
  | 'not_found'
  | 'version_conflict'
  | 'limit_reached'
  | 'invalid_sidecar'
  | 'too_large';

export class NoteAnnotationsError extends Error {
  override readonly name = 'NoteAnnotationsError';
  constructor(
    message: string,
    readonly code: NoteAnnotationsErrorCode,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NoteAnnotationsServiceOptions {
  db: Database.Database;
  docWorkspaces: DocWorkspaceService;
  workspaces?: WorkspaceRegistry;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

export interface AnnotationMutationContext {
  actor?: DocMutationActor;
  skipSyncLock?: boolean;
  lockToken?: VaultWriteLockToken;
  nowMs?: number;
}

interface RawSidecarRead {
  exists: boolean;
  state: 'ok' | 'invalid';
  version: string | null;
  sidecar: NoteAnnotationSidecar | null;
  rawBytes: Buffer | null;
  error?: string;
}

interface RawInkRead {
  exists: boolean;
  inkData: NoteAnnotationInkData | null;
  rawBytes: Buffer | null;
  error?: string;
}

const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const MAX_SIDECAR_WALK_DEPTH = 32;

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isValidUtf8Buffer(buf: Buffer): boolean {
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf);
}

function atomicWriteBuffer(absPath: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup error.
    }
    throw err;
  }
}

function pruneEmptyAnnotationDirs(startDir: string, vaultRealPath: string): void {
  const annRoot = path.join(vaultRealPath, NOTE_ANNOTATIONS_DIR);
  let cur = path.resolve(startDir);
  while (cur !== vaultRealPath && isContained(annRoot, cur)) {
    try {
      const entries = fs.readdirSync(cur);
      if (entries.length > 0) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    if (cur === annRoot) break;
    cur = path.dirname(cur);
  }
}

export interface DetailedNoteAnnotationEntry {
  vaultId: string;
  vaultName: string;
  notePath: string;
  annotation: NoteAnnotation;
  anchorStatus: ReanchorStatus | 'non_text';
}

export interface DetailedNoteAnnotationsListResult {
  vaultId: string;
  vaultName: string;
  notePath: string | null;
  sidecarState: 'ok' | 'invalid';
  sidecarError?: string;
  entries: DetailedNoteAnnotationEntry[];
}

export interface NoteAnnotationCountSummary {
  notePath: string;
  total: number;
  byKind: Record<NoteAnnotationKind, number>;
}

export interface NoteMarkdownForAnnotation {
  vault: DocWorkspace;
  vaultRealPath: string;
  relPath: string;
  markdown: string;
  sidecarState: 'ok' | 'invalid';
  sidecarVersion: string | null;
  sidecarError?: string;
}

export class NoteAnnotationsService {
  private readonly db: Database.Database;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly workspaces?: WorkspaceRegistry;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private notesSync: NotesSyncService | null = null;
  private readonly unsubAnnotationsWatch: () => void;

  constructor(opts: NoteAnnotationsServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.workspaces = opts.workspaces;
    this.logger = opts.logger;

    this.docWorkspaces.setAnnotationLifecycleHook(this.createLifecycleHook());
    this.unsubAnnotationsWatch = this.docWorkspaces.onAnnotationsChange((workspaceId, relPaths) => {
      this.handleExternalChanges(workspaceId, relPaths);
    });
  }

  attachSyncService(sync: NotesSyncService): void {
    this.notesSync = sync;
  }

  close(): void {
    this.unsubAnnotationsWatch();
    this.docWorkspaces.setAnnotationLifecycleHook(null);
  }

  // -------------------------------------------------------------------------
  // Validation & safe path resolution

  private requireNotesVault(vaultId: string): { vault: DocWorkspace; vaultRealPath: string } {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(`Notes vault not found: ${vaultId}`);
    }
    const vaultRealPath = fs.realpathSync(ws.path);
    return { vault: ws, vaultRealPath };
  }

  private requireMarkdownNote(
    vaultId: string,
    rawNotePath: string,
  ): { vault: DocWorkspace; vaultRealPath: string; relPath: string; absPath: string } {
    const { vault, vaultRealPath } = this.requireNotesVault(vaultId);
    if (this.workspaces) {
      // Synchronous realpath + containment check against configured workspace roots.
      const roots = this.workspaces.getRoots();
      const containedInRoot = roots.some((root) => {
        try {
          return isContained(fs.realpathSync(root), vaultRealPath);
        } catch {
          return false;
        }
      });
      if (!containedInRoot) {
        throw new NoteAnnotationsError(
          `Vault path is outside configured workspace roots: ${vaultId}`,
          'bad_request',
          400,
        );
      }
    }
    let resolved: { workspace: DocWorkspace; absPath: string; relPath: string };
    try {
      resolved = this.docWorkspaces.resolveExistingPath(vaultId, rawNotePath);
    } catch (err) {
      if (
        err instanceof DocWorkspaceValidationError &&
        /does not exist|not found/i.test(err.message)
      ) {
        throw new DocWorkspaceNotFoundError(err.message);
      }
      throw err;
    }
    if (!resolved.relPath) {
      throw new NoteAnnotationsError('Note path is required.', 'bad_request', 400);
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(resolved.absPath);
    } catch {
      throw new DocWorkspaceNotFoundError(`Note not found: ${resolved.relPath}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new NoteAnnotationsError(
        `Annotations require a regular Markdown file: ${resolved.relPath}`,
        'bad_request',
        400,
      );
    }
    if (!MARKDOWN_EXT_RE.test(resolved.relPath)) {
      throw new NoteAnnotationsError(
        `Annotations are only supported on Markdown files (.md/.markdown): ${resolved.relPath}`,
        'bad_request',
        400,
      );
    }
    return { vault, vaultRealPath, relPath: resolved.relPath, absPath: resolved.absPath };
  }

  private resolveSafeSidecarAbsPath(vaultRealPath: string, sidecarRelPath: string): string {
    if (!isAnnotationSidecarOrInkPath(sidecarRelPath)) {
      throw new NoteAnnotationsError(`Invalid annotation sidecar path: ${sidecarRelPath}`, 'bad_request', 400);
    }
    const parts = sidecarRelPath.replace(/\\/g, '/').split('/').filter(Boolean);
    let cur = vaultRealPath;
    for (const part of parts) {
      cur = path.join(cur, part);
      if (!isContained(vaultRealPath, cur)) {
        throw new NoteAnnotationsError(`Sidecar path escapes vault root: ${sidecarRelPath}`, 'bad_request', 400);
      }
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          throw new NoteAnnotationsError(
            `Refusing symlink under .annotations/: ${sidecarRelPath}`,
            'invalid_sidecar',
            409,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
    }
    return cur;
  }

  private readRawSidecar(vaultRealPath: string, noteRelPath: string): RawSidecarRead {
    const sidecarRelPath = annotationSidecarRelPath(noteRelPath);
    let absPath: string;
    try {
      absPath = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRelPath);
    } catch (err) {
      return {
        exists: true,
        state: 'invalid',
        version: null,
        sidecar: null,
        rawBytes: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const nofollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(absPath, fs.constants.O_RDONLY | nofollow);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { exists: false, state: 'ok', version: null, sidecar: null, rawBytes: null };
      }
      return {
        exists: true,
        state: 'invalid',
        version: null,
        sidecar: null,
        rawBytes: null,
        error: `Could not open annotation sidecar (${code ?? 'read_error'}).`,
      };
    }

    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        return {
          exists: true,
          state: 'invalid',
          version: null,
          sidecar: null,
          rawBytes: null,
          error: 'Annotation sidecar path is not a regular file.',
        };
      }
      if (st.size > MAX_ANNOTATION_SIDECAR_BYTES) {
        return {
          exists: true,
          state: 'invalid',
          version: null,
          sidecar: null,
          rawBytes: null,
          error: `Annotation sidecar exceeds maximum size (${MAX_ANNOTATION_SIDECAR_BYTES} bytes).`,
        };
      }
      const buf = fs.readFileSync(fd);
      const version = sha256Buffer(buf);
      if (!isValidUtf8Buffer(buf)) {
        return {
          exists: true,
          state: 'invalid',
          version,
          sidecar: null,
          rawBytes: buf,
          error: 'Annotation sidecar contains invalid UTF-8 bytes.',
        };
      }
      const parsed = parseAnnotationSidecarJson(buf.toString('utf8'));
      if (!parsed.ok) {
        return {
          exists: true,
          state: 'invalid',
          version,
          sidecar: null,
          rawBytes: buf,
          error: parsed.error,
        };
      }
      return {
        exists: true,
        state: 'ok',
        version,
        sidecar: parsed.sidecar,
        rawBytes: buf,
      };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  private readRawInkFile(
    vaultRealPath: string,
    noteRelPath: string,
    annId: string,
  ): RawInkRead {
    const inkRelPath = annotationInkStrokeRelPath(noteRelPath, annId);
    let absPath: string;
    try {
      absPath = this.resolveSafeSidecarAbsPath(vaultRealPath, inkRelPath);
    } catch (err) {
      return {
        exists: true,
        inkData: null,
        rawBytes: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const nofollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(absPath, fs.constants.O_RDONLY | nofollow);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { exists: false, inkData: null, rawBytes: null };
      }
      return {
        exists: true,
        inkData: null,
        rawBytes: null,
        error: `Could not open ink stroke file (${code ?? 'read_error'}).`,
      };
    }

    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        return {
          exists: true,
          inkData: null,
          rawBytes: null,
          error: 'Ink stroke path is not a regular file.',
        };
      }
      if (st.size > MAX_INK_DATA_BYTES) {
        return {
          exists: true,
          inkData: null,
          rawBytes: null,
          error: `Ink stroke file exceeds maximum size (${MAX_INK_DATA_BYTES} bytes).`,
        };
      }
      const buf = fs.readFileSync(fd);
      if (!isValidUtf8Buffer(buf)) {
        return {
          exists: true,
          inkData: null,
          rawBytes: buf,
          error: 'Ink stroke file contains invalid UTF-8 bytes.',
        };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(buf.toString('utf8'));
      } catch (err) {
        return {
          exists: true,
          inkData: null,
          rawBytes: buf,
          error: `Invalid ink JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const validated = NoteAnnotationInkData.safeParse(parsedJson);
      if (!validated.success) {
        return {
          exists: true,
          inkData: null,
          rawBytes: buf,
          error: validated.error.issues[0]?.message ?? 'Invalid ink schema.',
        };
      }
      return { exists: true, inkData: validated.data, rawBytes: buf };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  private hydrateInkAnnotations(
    vaultRealPath: string,
    noteRelPath: string,
    annotations: readonly NoteAnnotation[],
  ): NoteAnnotation[] {
    return annotations.map((ann) => {
      if (ann.kind !== 'ink' || ann.deleted === true) return ann;
      const read = this.readRawInkFile(vaultRealPath, noteRelPath, ann.id);
      if (read.inkData) {
        return { ...ann, inkData: read.inkData };
      }
      if (read.exists && read.error) {
        this.logger?.warn(
          { noteRelPath, annId: ann.id, err: read.error },
          'ignoring unreadable annotation ink file',
        );
      }
      return ann;
    });
  }

  // -------------------------------------------------------------------------
  // Public Read APIs

  listForNote(vaultId: string, rawNotePath: string): NoteAnnotationsListResponse {
    const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, rawNotePath);
    const read = this.readRawSidecar(vaultRealPath, relPath);

    if (read.exists) {
      this.syncIndexRowForRead(vaultId, relPath, read);
    } else {
      this.deleteIndexRowsForNote(vaultId, relPath);
    }

    if (read.state === 'invalid') {
      return {
        path: relPath,
        annotations: [],
        version: read.version,
        state: 'invalid',
        error: read.error ?? 'Annotation sidecar is invalid.',
      };
    }

    const live = (read.sidecar?.annotations ?? []).filter((ann) => ann.deleted !== true);
    const hydrated = this.hydrateInkAnnotations(vaultRealPath, relPath, live);
    return {
      path: relPath,
      annotations: hydrated,
      version: read.version,
      state: 'ok',
    };
  }

  listAll(
    vaultId: string,
    opts?: { kind?: string | null; limit?: number | null },
  ): NoteAnnotationsAllResponse {
    this.requireNotesVault(vaultId);

    let kindFilter: NoteAnnotationKind | null = null;
    if (opts?.kind !== undefined && opts?.kind !== null && opts.kind !== '') {
      if (!isAnnotationKind(opts.kind)) {
        throw new NoteAnnotationsError(
          `Invalid annotation kind filter: ${opts.kind}`,
          'bad_request',
          400,
        );
      }
      kindFilter = opts.kind;
    }

    let limit = DEFAULT_ANNOTATIONS_LIST_LIMIT;
    if (opts?.limit !== undefined && opts?.limit !== null) {
      if (!Number.isInteger(opts.limit) || opts.limit <= 0) {
        throw new NoteAnnotationsError('limit must be a positive integer.', 'bad_request', 400);
      }
      limit = Math.min(opts.limit, MAX_ANNOTATIONS_LIST_LIMIT);
    }

    this.reconcileVault(vaultId, { emitEvents: false });

    const sql = kindFilter
      ? `SELECT workspace_id, note_path, id, kind, color, callout_style, title, quote_excerpt, updated_at
         FROM note_annotation_index
         WHERE workspace_id = ? AND kind = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      : `SELECT workspace_id, note_path, id, kind, color, callout_style, title, quote_excerpt, updated_at
         FROM note_annotation_index
         WHERE workspace_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`;

    const rows = (kindFilter
      ? this.db.prepare(sql).all(vaultId, kindFilter, limit)
      : this.db.prepare(sql).all(vaultId, limit)) as Array<{
      workspace_id: string;
      note_path: string;
      id: string;
      kind: NoteAnnotationKind;
      color: NoteAnnotationIndexItem['color'];
      callout_style: NoteAnnotationIndexItem['calloutStyle'];
      title: string | null;
      quote_excerpt: string;
      updated_at: string;
    }>;

    return {
      annotations: rows.map((r) => ({
        vaultId: r.workspace_id,
        notePath: r.note_path,
        id: r.id,
        kind: r.kind,
        color: r.color,
        calloutStyle: r.callout_style,
        title: r.title,
        quoteExcerpt: r.quote_excerpt,
        updatedAt: r.updated_at,
      })),
    };
  }

  /**
   * PA-284: Lightweight counts-only summary for the system-prompt hint on the
   * currently open note. Never throws or mutates; returns `null` when the note
   * cannot be resolved or its sidecar is invalid.
   */
  countForNote(vaultId: string, rawNotePath: string): NoteAnnotationCountSummary | null {
    try {
      const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, rawNotePath);
      const read = this.readRawSidecar(vaultRealPath, relPath);
      if (read.state === 'invalid' || !read.sidecar) return null;
      const byKind: Record<NoteAnnotationKind, number> = {
        callout: 0,
        remark: 0,
        highlight: 0,
        ink: 0,
      };
      let total = 0;
      for (const ann of read.sidecar.annotations) {
        if (ann.deleted === true) continue;
        byKind[ann.kind] = (byKind[ann.kind] ?? 0) + 1;
        total += 1;
      }
      return { notePath: relPath, total, byKind };
    } catch {
      return null;
    }
  }

  /**
   * PA-284: Safely resolves a Markdown note in `vaultId`, reads its raw UTF-8
   * source, and inspects its current sidecar state/version for quote
   * verification prior to `create_note_annotation`.
   */
  readNoteForAnnotation(vaultId: string, rawNotePath: string): NoteMarkdownForAnnotation {
    const { vault, vaultRealPath, relPath, absPath } = this.requireMarkdownNote(vaultId, rawNotePath);
    const markdown = fs.readFileSync(absPath, 'utf8');
    const read = this.readRawSidecar(vaultRealPath, relPath);
    return {
      vault,
      vaultRealPath,
      relPath,
      markdown,
      sidecarState: read.state,
      sidecarVersion: read.version,
      ...(read.error ? { sidecarError: read.error } : {}),
    };
  }

  private computeAnchorStatus(
    vaultId: string,
    noteRelPath: string,
    ann: NoteAnnotation,
    indexCache: Map<string, PlainTextIndex | null>,
  ): ReanchorStatus | 'non_text' {
    if (ann.anchorType !== 'text' || ann.kind === 'ink') return 'non_text';
    let plainIndex = indexCache.get(noteRelPath);
    if (plainIndex === undefined) {
      try {
        const { absPath } = this.requireMarkdownNote(vaultId, noteRelPath);
        const markdown = fs.readFileSync(absPath, 'utf8');
        plainIndex = buildPlainTextIndexFromMarkdown(markdown);
      } catch {
        plainIndex = null;
      }
      indexCache.set(noteRelPath, plainIndex);
    }
    if (!plainIndex) return 'orphaned';
    return reanchorAnnotation(plainIndex, {
      quoteExact: ann.quote.exact,
      quotePrefix: ann.quote.prefix,
      quoteSuffix: ann.quote.suffix,
      startOffset: ann.startOffset,
      endOffset: ann.endOffset,
      headingAnchor: ann.headingAnchor,
    }).status;
  }

  /**
   * PA-284: Returns full live annotations with computed anchor status for
   * agent tools (`list_note_annotations` in Pocket Agent and `/mcp`).
   */
  listDetailed(
    vaultId: string,
    opts?: { path?: string | null; kind?: string | null; limit?: number | null },
  ): DetailedNoteAnnotationsListResult {
    const { vault, vaultRealPath } = this.requireNotesVault(vaultId);

    let kindFilter: NoteAnnotationKind | null = null;
    if (opts?.kind !== undefined && opts?.kind !== null && opts.kind !== '') {
      if (!isAnnotationKind(opts.kind)) {
        throw new NoteAnnotationsError(
          `Invalid annotation kind filter: ${opts.kind}`,
          'bad_request',
          400,
        );
      }
      kindFilter = opts.kind;
    }

    let limit = DEFAULT_ANNOTATIONS_LIST_LIMIT;
    if (opts?.limit !== undefined && opts?.limit !== null) {
      if (!Number.isInteger(opts.limit) || opts.limit <= 0) {
        throw new NoteAnnotationsError('limit must be a positive integer.', 'bad_request', 400);
      }
      limit = Math.min(opts.limit, MAX_ANNOTATIONS_LIST_LIMIT);
    }

    const indexCache = new Map<string, PlainTextIndex | null>();

    if (opts?.path && opts.path.trim()) {
      const listRes = this.listForNote(vaultId, opts.path.trim());
      if (listRes.state === 'invalid') {
        return {
          vaultId: vault.id,
          vaultName: vault.name,
          notePath: listRes.path,
          sidecarState: 'invalid',
          ...(listRes.error ? { sidecarError: listRes.error } : {}),
          entries: [],
        };
      }
      const filtered = listRes.annotations
        .filter((a) => !kindFilter || a.kind === kindFilter)
        .slice(0, limit);
      return {
        vaultId: vault.id,
        vaultName: vault.name,
        notePath: listRes.path,
        sidecarState: 'ok',
        entries: filtered.map((ann) => ({
          vaultId: vault.id,
          vaultName: vault.name,
          notePath: listRes.path,
          annotation: ann,
          anchorStatus: this.computeAnchorStatus(vault.id, listRes.path, ann, indexCache),
        })),
      };
    }

    const allRes = this.listAll(vaultId, { kind: kindFilter, limit });
    const sidecarCache = new Map<string, Map<string, NoteAnnotation>>();
    const entries: DetailedNoteAnnotationEntry[] = [];
    for (const item of allRes.annotations) {
      let byId = sidecarCache.get(item.notePath);
      if (!byId) {
        byId = new Map<string, NoteAnnotation>();
        const read = this.readRawSidecar(vaultRealPath, item.notePath);
        if (read.state === 'ok' && read.sidecar) {
          const hydrated = this.hydrateInkAnnotations(
            vaultRealPath,
            item.notePath,
            read.sidecar.annotations.filter((a) => a.deleted !== true),
          );
          for (const ann of hydrated) {
            byId.set(ann.id, ann);
          }
        }
        sidecarCache.set(item.notePath, byId);
      }
      const full = byId.get(item.id);
      if (!full) continue;
      if (kindFilter && full.kind !== kindFilter) continue;
      entries.push({
        vaultId: vault.id,
        vaultName: vault.name,
        notePath: item.notePath,
        annotation: full,
        anchorStatus: this.computeAnchorStatus(vault.id, item.notePath, full, indexCache),
      });
      if (entries.length >= limit) break;
    }

    return {
      vaultId: vault.id,
      vaultName: vault.name,
      notePath: null,
      sidecarState: 'ok',
      entries,
    };
  }

  // -------------------------------------------------------------------------
  // Public Write APIs

  private async runUnderLocks<T>(
    vaultId: string,
    sidecarAbsPath: string,
    ctx: AnnotationMutationContext | undefined,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const runWithFileLock = () =>
      this.docWorkspaces.withFileMutationLock(sidecarAbsPath, vaultId, async () => fn());
    if (this.notesSync && !ctx?.skipSyncLock) {
      return this.notesSync.withVaultWriteLock(vaultId, () => runWithFileLock(), ctx?.lockToken);
    }
    return runWithFileLock();
  }

  async create(
    vaultId: string,
    input: CreateNoteAnnotationRequest,
    ctx?: AnnotationMutationContext,
  ): Promise<NoteAnnotationMutationResponse> {
    const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, input.path);
    const normalized = normalizeCreateNoteAnnotationInput(input, { allowInk: true });
    if (!normalized.ok) {
      throw new NoteAnnotationsError(
        normalized.message,
        normalized.code,
        normalized.code === 'too_large' ? 413 : 400,
      );
    }

    const sidecarRelPath = annotationSidecarRelPath(relPath);
    const sidecarAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRelPath);

    return this.runUnderLocks(vaultId, sidecarAbsPath, ctx, () => {
      // Re-verify note still exists inside lock.
      this.requireMarkdownNote(vaultId, relPath);

      const current = this.readRawSidecar(vaultRealPath, relPath);
      if (current.state === 'invalid') {
        throw new NoteAnnotationsError(
          `Cannot modify invalid or newer-version annotation sidecar: ${current.error ?? 'invalid format'}`,
          'invalid_sidecar',
          409,
        );
      }

      if (input.baseVersion !== current.version) {
        throw new NoteAnnotationsError(
          'Annotation sidecar changed since last read; reload and retry.',
          'version_conflict',
          409,
          { currentVersion: current.version },
        );
      }

      const nowMs = ctx?.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const existing = compactExpiredAnnotationTombstones(current.sidecar?.annotations ?? [], nowMs);
      const liveCount = existing.filter((a) => a.deleted !== true).length;
      if (liveCount >= MAX_ANNOTATIONS_PER_NOTE) {
        throw new NoteAnnotationsError(
          `Annotation limit reached (${MAX_ANNOTATIONS_PER_NOTE} live annotations per note).`,
          'limit_reached',
          409,
        );
      }

      const fields = normalized.value;
      const createdId = generateUlid(nowMs);
      const created: NoteAnnotation = {
        id: createdId,
        kind: fields.kind,
        anchorType: fields.anchorType,
        color: fields.color,
        calloutStyle: fields.calloutStyle,
        displayMode: fields.displayMode,
        matchAll: fields.matchAll,
        title: fields.title,
        body: fields.body,
        quote: fields.quote,
        startOffset: fields.startOffset,
        endOffset: fields.endOffset,
        headingAnchor: fields.headingAnchor,
        targetRef: fields.targetRef,
        source: fields.source,
        ...(fields.chatId ? { chatId: fields.chatId } : {}),
        ...(fields.aiModel ? { aiModel: fields.aiModel } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const nextSidecar: NoteAnnotationSidecar = {
        version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
        note: relPath,
        annotations: [...existing, created],
      };

      // Validate sidecar + ink payload sizes & safe paths BEFORE mutating either file.
      const serializedSidecar = serializeAnnotationSidecar(nextSidecar);
      if (Buffer.byteLength(serializedSidecar, 'utf8') > MAX_ANNOTATION_SIDECAR_BYTES) {
        throw new NoteAnnotationsError(
          `Annotation sidecar exceeds maximum size (${MAX_ANNOTATION_SIDECAR_BYTES} bytes).`,
          'too_large',
          413,
        );
      }

      let stampedInk: NoteAnnotationInkData | null = null;
      let inkRelPath: string | null = null;
      let inkAbsPath: string | null = null;
      let inkBytes: Buffer | null = null;
      if (fields.kind === 'ink' && fields.inkData) {
        stampedInk = { ...fields.inkData, updatedAt: nowIso };
        const serializedInk = serializeAnnotationInkData(stampedInk);
        inkBytes = Buffer.from(serializedInk, 'utf8');
        if (inkBytes.byteLength > MAX_INK_DATA_BYTES) {
          throw new NoteAnnotationsError(
            `inkData exceeds maximum size (${MAX_INK_DATA_BYTES} bytes).`,
            'too_large',
            413,
          );
        }
        inkRelPath = annotationInkStrokeRelPath(relPath, createdId);
        inkAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, inkRelPath);
      }

      const actor = ctx?.actor ?? 'user';
      if (inkRelPath && inkAbsPath && inkBytes) {
        atomicWriteBuffer(inkAbsPath, inkBytes);
        this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
          relPath: inkRelPath,
          prevBytes: null,
          nextBytes: inkBytes,
          actor,
          summary: `Added ink strokes for annotation ${createdId} on ${relPath}`,
        });
      }

      const { version, canonicalSidecar } = this.commitSidecarWrite({
        vaultId,
        vaultRealPath,
        noteRelPath: relPath,
        sidecarRelPath,
        sidecarAbsPath,
        prevBytes: current.rawBytes,
        nextSidecar,
        actor,
        summary: `Added ${created.kind} annotation on ${relPath}`,
      });

      const saved = canonicalSidecar.annotations.find((a) => a.id === created.id) ?? created;
      return {
        annotation: stampedInk ? { ...saved, inkData: stampedInk } : saved,
        version,
      };
    });
  }

  async update(
    vaultId: string,
    annId: string,
    input: UpdateNoteAnnotationRequest,
    ctx?: AnnotationMutationContext,
  ): Promise<NoteAnnotationMutationResponse> {
    const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, input.path);
    const sidecarRelPath = annotationSidecarRelPath(relPath);
    const sidecarAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRelPath);

    return this.runUnderLocks(vaultId, sidecarAbsPath, ctx, () => {
      this.requireMarkdownNote(vaultId, relPath);

      const current = this.readRawSidecar(vaultRealPath, relPath);
      if (current.state === 'invalid') {
        throw new NoteAnnotationsError(
          `Cannot modify invalid or newer-version annotation sidecar: ${current.error ?? 'invalid format'}`,
          'invalid_sidecar',
          409,
        );
      }

      if (input.baseVersion !== current.version) {
        throw new NoteAnnotationsError(
          'Annotation sidecar changed since last read; reload and retry.',
          'version_conflict',
          409,
          { currentVersion: current.version },
        );
      }

      if (!current.sidecar) {
        throw new NoteAnnotationsError(`Annotation not found: ${annId}`, 'not_found', 404);
      }

      const existingIdx = current.sidecar.annotations.findIndex(
        (a) => a.id === annId && a.deleted !== true,
      );
      if (existingIdx === -1) {
        throw new NoteAnnotationsError(`Annotation not found: ${annId}`, 'not_found', 404);
      }

      const existingAnn = current.sidecar.annotations[existingIdx]!;
      const existingInkRead =
        existingAnn.kind === 'ink'
          ? this.readRawInkFile(vaultRealPath, relPath, annId)
          : null;

      const normalized = normalizeUpdateNoteAnnotationInput(existingAnn, input, {
        allowInk: true,
        existingInkMode: existingInkRead?.inkData?.mode ?? null,
      });
      if (!normalized.ok) {
        throw new NoteAnnotationsError(
          normalized.message,
          normalized.code,
          normalized.code === 'too_large' ? 413 : 400,
        );
      }

      const prevUpdatedMs = Date.parse(existingAnn.updatedAt);
      let nowMs = ctx?.nowMs ?? Date.now();
      if (
        normalized.value.inkData !== undefined &&
        Number.isFinite(prevUpdatedMs) &&
        nowMs <= prevUpdatedMs
      ) {
        // Ensure ink-only PATCHes always advance updatedAt and sidecar version once
        // even when two rapid saves land within the same wall-clock millisecond.
        nowMs = prevUpdatedMs + 1;
      }
      const nowIso = new Date(nowMs).toISOString();

      const { inkData: patchedInkData, ...metaFields } = normalized.value;
      const updatedAnn: NoteAnnotation = {
        ...metaFields,
        updatedAt: nowIso,
      };

      const replaced = current.sidecar.annotations.map((a, idx) => (idx === existingIdx ? updatedAnn : a));
      const compacted = compactExpiredAnnotationTombstones(replaced, nowMs);

      const nextSidecar: NoteAnnotationSidecar = {
        version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
        note: relPath,
        annotations: compacted,
      };

      const serializedSidecar = serializeAnnotationSidecar(nextSidecar);
      if (Buffer.byteLength(serializedSidecar, 'utf8') > MAX_ANNOTATION_SIDECAR_BYTES) {
        throw new NoteAnnotationsError(
          `Annotation sidecar exceeds maximum size (${MAX_ANNOTATION_SIDECAR_BYTES} bytes).`,
          'too_large',
          413,
        );
      }

      let stampedInk: NoteAnnotationInkData | null = null;
      let inkRelPath: string | null = null;
      let inkAbsPath: string | null = null;
      let inkBytes: Buffer | null = null;
      if (patchedInkData) {
        stampedInk = { ...patchedInkData, updatedAt: nowIso };
        const serializedInk = serializeAnnotationInkData(stampedInk);
        inkBytes = Buffer.from(serializedInk, 'utf8');
        if (inkBytes.byteLength > MAX_INK_DATA_BYTES) {
          throw new NoteAnnotationsError(
            `inkData exceeds maximum size (${MAX_INK_DATA_BYTES} bytes).`,
            'too_large',
            413,
          );
        }
        inkRelPath = annotationInkStrokeRelPath(relPath, annId);
        inkAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, inkRelPath);
      }

      const actor = ctx?.actor ?? 'user';
      if (inkRelPath && inkAbsPath && inkBytes) {
        atomicWriteBuffer(inkAbsPath, inkBytes);
        this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
          relPath: inkRelPath,
          prevBytes: existingInkRead?.rawBytes ?? null,
          nextBytes: inkBytes,
          actor,
          summary: `Updated ink strokes for annotation ${annId} on ${relPath}`,
        });
      }

      const { version, canonicalSidecar } = this.commitSidecarWrite({
        vaultId,
        vaultRealPath,
        noteRelPath: relPath,
        sidecarRelPath,
        sidecarAbsPath,
        prevBytes: current.rawBytes,
        nextSidecar,
        actor,
        summary: `Updated ${updatedAnn.kind} annotation on ${relPath}`,
      });

      const saved = canonicalSidecar.annotations.find((a) => a.id === annId) ?? updatedAnn;
      const finalInk = stampedInk ?? existingInkRead?.inkData ?? null;
      return {
        annotation: finalInk ? { ...saved, inkData: finalInk } : saved,
        version,
      };
    });
  }

  /**
   * PA-283 (Notes Annotations 3/5): Atomically updates anchor selectors/offsets
   * for multiple annotations on a note in a single locked sidecar write.
   *
   * No-op invariant: if every item in `updates` resolves to the exact same
   * persisted fields already on disk, no `updatedAt` timestamp is bumped and
   * zero disk/version writes occur.
   */
  async batchUpdate(
    vaultId: string,
    input: BatchUpdateNoteAnnotationsRequest,
    ctx?: AnnotationMutationContext,
  ): Promise<NoteAnnotationsBatchMutationResponse> {
    const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, input.path);
    const seenIds = new Set<string>();
    for (const item of input.updates) {
      if (seenIds.has(item.id)) {
        throw new NoteAnnotationsError(
          `Duplicate annotation id in batch update: ${item.id}`,
          'bad_request',
          400,
        );
      }
      seenIds.add(item.id);
    }

    const sidecarRelPath = annotationSidecarRelPath(relPath);
    const sidecarAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRelPath);

    return this.runUnderLocks(vaultId, sidecarAbsPath, ctx, () => {
      this.requireMarkdownNote(vaultId, relPath);

      const current = this.readRawSidecar(vaultRealPath, relPath);
      if (current.state === 'invalid') {
        throw new NoteAnnotationsError(
          `Cannot modify invalid or newer-version annotation sidecar: ${current.error ?? 'invalid format'}`,
          'invalid_sidecar',
          409,
        );
      }

      if (input.baseVersion !== current.version) {
        throw new NoteAnnotationsError(
          'Annotation sidecar changed since last read; reload and retry.',
          'version_conflict',
          409,
          { currentVersion: current.version },
        );
      }

      if (!current.sidecar) {
        throw new NoteAnnotationsError(
          `Annotation not found: ${input.updates[0]?.id ?? 'unknown'}`,
          'not_found',
          404,
        );
      }

      const byId = new Map<string, number>();
      for (let i = 0; i < current.sidecar.annotations.length; i++) {
        const ann = current.sidecar.annotations[i]!;
        if (ann.deleted !== true) byId.set(ann.id, i);
      }

      const nowMs = ctx?.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const nextList = [...current.sidecar.annotations];
      const updatedIds: string[] = [];

      for (const item of input.updates) {
        const idx = byId.get(item.id);
        if (idx === undefined) {
          throw new NoteAnnotationsError(`Annotation not found: ${item.id}`, 'not_found', 404);
        }
        const existingAnn = nextList[idx]!;
        const normalized = normalizeUpdateNoteAnnotationInput(
          existingAnn,
          {
            ...(item.quote !== undefined ? { quote: item.quote } : {}),
            ...(item.startOffset !== undefined ? { startOffset: item.startOffset } : {}),
            ...(item.endOffset !== undefined ? { endOffset: item.endOffset } : {}),
            ...(item.headingAnchor !== undefined ? { headingAnchor: item.headingAnchor } : {}),
          },
          { allowInk: true },
        );
        if (!normalized.ok) {
          throw new NoteAnnotationsError(normalized.message, normalized.code, 400);
        }

        const nextVal = normalized.value;
        const changed =
          nextVal.startOffset !== existingAnn.startOffset ||
          nextVal.endOffset !== existingAnn.endOffset ||
          nextVal.headingAnchor !== existingAnn.headingAnchor ||
          nextVal.matchAll !== existingAnn.matchAll ||
          nextVal.quote.exact !== existingAnn.quote.exact ||
          nextVal.quote.prefix !== existingAnn.quote.prefix ||
          nextVal.quote.suffix !== existingAnn.quote.suffix;

        if (!changed) continue;

        nextList[idx] = {
          ...nextVal,
          updatedAt: nowIso,
        };
        updatedIds.push(item.id);
      }

      if (updatedIds.length === 0) {
        const live = this.hydrateInkAnnotations(
          vaultRealPath,
          relPath,
          current.sidecar.annotations.filter((a) => a.deleted !== true),
        );
        return {
          annotations: live,
          updatedIds: [],
          version: current.version!,
        };
      }

      const compacted = compactExpiredAnnotationTombstones(nextList, nowMs);
      const nextSidecar: NoteAnnotationSidecar = {
        version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
        note: relPath,
        annotations: compacted,
      };

      const { version, canonicalSidecar } = this.commitSidecarWrite({
        vaultId,
        vaultRealPath,
        noteRelPath: relPath,
        sidecarRelPath,
        sidecarAbsPath,
        prevBytes: current.rawBytes,
        nextSidecar,
        actor: ctx?.actor ?? 'user',
        summary: `Updated ${updatedIds.length} annotation anchor${updatedIds.length === 1 ? '' : 's'} on ${relPath}`,
      });

      const live = this.hydrateInkAnnotations(
        vaultRealPath,
        relPath,
        canonicalSidecar.annotations.filter((a) => a.deleted !== true),
      );
      return { annotations: live, updatedIds, version };
    });
  }

  async remove(
    vaultId: string,
    annId: string,
    input: { path: string; baseVersion: string },
    ctx?: AnnotationMutationContext,
  ): Promise<NoteAnnotationDeleteResponse> {
    const { vaultRealPath, relPath } = this.requireMarkdownNote(vaultId, input.path);
    const sidecarRelPath = annotationSidecarRelPath(relPath);
    const sidecarAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRelPath);

    return this.runUnderLocks(vaultId, sidecarAbsPath, ctx, () => {
      this.requireMarkdownNote(vaultId, relPath);

      const current = this.readRawSidecar(vaultRealPath, relPath);
      if (current.state === 'invalid') {
        throw new NoteAnnotationsError(
          `Cannot modify invalid or newer-version annotation sidecar: ${current.error ?? 'invalid format'}`,
          'invalid_sidecar',
          409,
        );
      }

      if (input.baseVersion !== current.version) {
        throw new NoteAnnotationsError(
          'Annotation sidecar changed since last read; reload and retry.',
          'version_conflict',
          409,
          { currentVersion: current.version },
        );
      }

      if (!current.sidecar) {
        throw new NoteAnnotationsError(`Annotation not found: ${annId}`, 'not_found', 404);
      }

      const existingIdx = current.sidecar.annotations.findIndex(
        (a) => a.id === annId && a.deleted !== true,
      );
      if (existingIdx === -1) {
        throw new NoteAnnotationsError(`Annotation not found: ${annId}`, 'not_found', 404);
      }

      const nowMs = ctx?.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const tombstoned: NoteAnnotation = {
        ...current.sidecar.annotations[existingIdx]!,
        deleted: true,
        updatedAt: nowIso,
      };

      const replaced = current.sidecar.annotations.map((a, idx) => (idx === existingIdx ? tombstoned : a));
      const compacted = compactExpiredAnnotationTombstones(replaced, nowMs);

      const nextSidecar: NoteAnnotationSidecar = {
        version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
        note: relPath,
        annotations: compacted,
      };

      const actor = ctx?.actor ?? 'user';
      const inkRelPath = annotationInkStrokeRelPath(relPath, annId);
      try {
        const inkAbsPath = this.resolveSafeSidecarAbsPath(vaultRealPath, inkRelPath);
        if (fs.existsSync(inkAbsPath) && fs.lstatSync(inkAbsPath).isFile()) {
          const prevInkBytes = fs.readFileSync(inkAbsPath);
          fs.rmSync(inkAbsPath, { force: true });
          pruneEmptyAnnotationDirs(path.dirname(inkAbsPath), vaultRealPath);
          this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
            relPath: inkRelPath,
            prevBytes: prevInkBytes,
            nextBytes: prevInkBytes,
            actor,
            summary: `Deleted ink strokes for annotation ${annId} on ${relPath}`,
            tombstone: true,
          });
        }
      } catch (err) {
        this.logger?.warn(
          { vaultId, inkRelPath, err: err instanceof Error ? err.message : String(err) },
          'failed deleting annotation ink stroke file',
        );
      }

      const { version } = this.commitSidecarWrite({
        vaultId,
        vaultRealPath,
        noteRelPath: relPath,
        sidecarRelPath,
        sidecarAbsPath,
        prevBytes: current.rawBytes,
        nextSidecar,
        actor,
        summary: `Deleted annotation ${annId} on ${relPath}`,
      });

      return { ok: true, id: annId, version };
    });
  }

  private commitSidecarWrite(params: {
    vaultId: string;
    vaultRealPath: string;
    noteRelPath: string;
    sidecarRelPath: string;
    sidecarAbsPath: string;
    prevBytes: Buffer | null;
    nextSidecar: NoteAnnotationSidecar;
    actor: DocMutationActor;
    summary: string;
  }): { version: string; canonicalSidecar: NoteAnnotationSidecar } {
    const serialized = serializeAnnotationSidecar(params.nextSidecar);
    const nextBytes = Buffer.from(serialized, 'utf8');
    if (nextBytes.byteLength > MAX_ANNOTATION_SIDECAR_BYTES) {
      throw new NoteAnnotationsError(
        `Annotation sidecar exceeds maximum size (${MAX_ANNOTATION_SIDECAR_BYTES} bytes).`,
        'too_large',
        413,
      );
    }

    const version = sha256Buffer(nextBytes);
    const parsedCanonical = parseAnnotationSidecarJson(serialized);
    const canonicalSidecar = parsedCanonical.ok ? parsedCanonical.sidecar : params.nextSidecar;

    // Byte-stability: skip disk write when serialized bytes are identical.
    const unchanged = params.prevBytes !== null && params.prevBytes.equals(nextBytes);
    if (!unchanged) {
      // Re-verify no symlinks in parent chain before writing.
      this.resolveSafeSidecarAbsPath(params.vaultRealPath, params.sidecarRelPath);
      atomicWriteBuffer(params.sidecarAbsPath, nextBytes);
      this.docWorkspaces.recordAnnotationSidecarVersion(params.vaultId, {
        relPath: params.sidecarRelPath,
        prevBytes: params.prevBytes,
        nextBytes,
        actor: params.actor,
        summary: params.summary,
      });
    }

    this.upsertIndexForSidecar(params.vaultId, params.noteRelPath, version, canonicalSidecar);
    this.docWorkspaces.syncAnnotationsWatcher(params.vaultId);
    if (!unchanged) {
      this.emitAnnotationsChanged(params.vaultId, params.noteRelPath, version);
    }

    return { version, canonicalSidecar };
  }

  // -------------------------------------------------------------------------
  // Derived SQLite index (`note_annotation_file_state` + `note_annotation_index`)

  private upsertIndexForSidecar(
    vaultId: string,
    noteRelPath: string,
    sidecarSha256: string,
    sidecar: NoteAnnotationSidecar,
  ): void {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO note_annotation_file_state (workspace_id, note_path, sidecar_sha256, state, updated_at)
           VALUES (?, ?, ?, 'ok', ?)
           ON CONFLICT (workspace_id, note_path) DO UPDATE SET
             sidecar_sha256 = excluded.sidecar_sha256,
             state = 'ok',
             updated_at = excluded.updated_at`,
        )
        .run(vaultId, noteRelPath, sidecarSha256, now);

      this.db
        .prepare('DELETE FROM note_annotation_index WHERE workspace_id = ? AND note_path = ?')
        .run(vaultId, noteRelPath);

      const insert = this.db.prepare(
        `INSERT INTO note_annotation_index (
           workspace_id, note_path, id, kind, color, callout_style, title,
           quote_excerpt, updated_at, sidecar_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ann of sidecar.annotations) {
        if (ann.deleted === true) continue;
        insert.run(
          vaultId,
          noteRelPath,
          ann.id,
          ann.kind,
          ann.color,
          ann.calloutStyle,
          ann.title,
          buildAnnotationQuoteExcerpt(ann.quote.exact || ann.targetRef || ''),
          ann.updatedAt,
          sidecarSha256,
        );
      }
    });
    tx();
  }

  private markIndexInvalidForNote(vaultId: string, noteRelPath: string, sidecarSha256: string | null): void {
    const now = Date.now();
    const shaKey = sidecarSha256 ?? `invalid:${now}`;
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO note_annotation_file_state (workspace_id, note_path, sidecar_sha256, state, updated_at)
           VALUES (?, ?, ?, 'invalid', ?)
           ON CONFLICT (workspace_id, note_path) DO UPDATE SET
             sidecar_sha256 = excluded.sidecar_sha256,
             state = 'invalid',
             updated_at = excluded.updated_at`,
        )
        .run(vaultId, noteRelPath, shaKey, now);
      this.db
        .prepare('DELETE FROM note_annotation_index WHERE workspace_id = ? AND note_path = ?')
        .run(vaultId, noteRelPath);
    });
    tx();
  }

  private deleteIndexRowsForNote(vaultId: string, noteRelPath: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM note_annotation_file_state WHERE workspace_id = ? AND note_path = ?')
        .run(vaultId, noteRelPath);
      this.db
        .prepare('DELETE FROM note_annotation_index WHERE workspace_id = ? AND note_path = ?')
        .run(vaultId, noteRelPath);
    });
    tx();
  }

  private syncIndexRowForRead(vaultId: string, noteRelPath: string, read: RawSidecarRead): boolean {
    const prev = this.db
      .prepare('SELECT sidecar_sha256, state FROM note_annotation_file_state WHERE workspace_id = ? AND note_path = ?')
      .get(vaultId, noteRelPath) as { sidecar_sha256: string; state: string } | undefined;

    if (!read.exists) {
      if (prev) {
        this.deleteIndexRowsForNote(vaultId, noteRelPath);
        return true;
      }
      return false;
    }

    if (read.state === 'invalid') {
      const nextKey = read.version ?? 'invalid';
      if (prev && prev.state === 'invalid' && prev.sidecar_sha256 === nextKey) {
        return false;
      }
      this.markIndexInvalidForNote(vaultId, noteRelPath, nextKey);
      return true;
    }

    if (prev && prev.state === 'ok' && prev.sidecar_sha256 === read.version) {
      return false;
    }
    this.upsertIndexForSidecar(vaultId, noteRelPath, read.version!, read.sidecar!);
    return true;
  }

  /**
   * Walks `<vault>/.annotations/` and synchronizes the derived SQLite index,
   * short-circuiting on matching `sha256`. Optionally emits `annotations_changed`
   * SSE events for every note whose sidecar changed or was deleted.
   */
  reconcileVault(vaultId: string, opts?: { emitEvents?: boolean }): void {
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return;
    }

    const annRoot = path.join(vaultRealPath, NOTE_ANNOTATIONS_DIR);
    const seenNotes = new Set<string>();
    const emitEvents = opts?.emitEvents === true;

    const existingStates = new Map<string, { sidecar_sha256: string; state: string }>();
    const stateRows = this.db
      .prepare('SELECT note_path, sidecar_sha256, state FROM note_annotation_file_state WHERE workspace_id = ?')
      .all(vaultId) as Array<{ note_path: string; sidecar_sha256: string; state: string }>;
    for (const r of stateRows) {
      existingStates.set(r.note_path, { sidecar_sha256: r.sidecar_sha256, state: r.state });
    }

    const walkAnnotationsDir = (dirAbs: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_SIDECAR_WALK_DEPTH) return;
      let dirents: fs.Dirent[];
      try {
        const st = fs.lstatSync(dirAbs);
        if (st.isSymbolicLink() || !st.isDirectory()) return;
        dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const childRel = `${relPrefix}/${d.name}`;
        const childAbs = path.join(dirAbs, d.name);
        if (d.isDirectory()) {
          if (d.name.endsWith('.ink')) continue;
          walkAnnotationsDir(childAbs, childRel, depth + 1);
        } else if (d.isFile() && isAnnotationSidecarJsonPath(childRel)) {
          const notePath = noteRelPathFromSidecarPath(childRel);
          if (!notePath) continue;
          seenNotes.add(notePath);
          const read = this.readRawSidecar(vaultRealPath, notePath);
          const changed = this.syncIndexRowForRead(vaultId, notePath, read);
          if (changed && emitEvents) {
            this.emitAnnotationsChanged(vaultId, notePath, read.version);
          }
        }
      }
    };

    if (fs.existsSync(annRoot)) {
      walkAnnotationsDir(annRoot, NOTE_ANNOTATIONS_DIR, 1);
    }

    // Prune notes whose sidecar no longer exists on disk.
    for (const oldNotePath of existingStates.keys()) {
      if (!seenNotes.has(oldNotePath)) {
        this.deleteIndexRowsForNote(vaultId, oldNotePath);
        if (emitEvents) {
          this.emitAnnotationsChanged(vaultId, oldNotePath, null);
        }
      }
    }
  }

  /**
   * Called by `WorkspaceWatcherManager` when files under `.annotations/` change
   * externally (e.g. git pull or another editor).
   */
  handleExternalChanges(vaultId: string, relPaths: Set<string> | null): void {
    if (!relPaths || relPaths.size === 0) {
      this.reconcileVault(vaultId, { emitEvents: true });
      return;
    }
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return;
    }

    const notePaths = new Set<string>();
    const inkChangedNotes = new Set<string>();
    for (const rel of relPaths) {
      const notePath = noteRelPathFromSidecarPath(rel);
      if (!notePath) {
        this.reconcileVault(vaultId, { emitEvents: true });
        return;
      }
      notePaths.add(notePath);
      if (!isAnnotationSidecarJsonPath(rel)) {
        inkChangedNotes.add(notePath);
      }
    }

    for (const notePath of notePaths) {
      const read = this.readRawSidecar(vaultRealPath, notePath);
      const changed = this.syncIndexRowForRead(vaultId, notePath, read);
      if (changed || inkChangedNotes.has(notePath)) {
        this.emitAnnotationsChanged(vaultId, notePath, read.version);
      }
    }
  }

  private emitAnnotationsChanged(vaultId: string, notePath: string, version: string | null): void {
    this.docWorkspaces.publishWorkspaceEvent(vaultId, {
      type: 'annotations_changed',
      vaultId,
      path: notePath,
      version,
      changedAt: Date.now(),
    });
  }

  // -------------------------------------------------------------------------
  // Lifecycle hook (rename, Trash delete, Trash restore, purge, undo)

  private createLifecycleHook(): AnnotationLifecycleHook {
    return {
      onRenamed: (workspaceId, pairs, opts) => this.handleFilesRenamed(workspaceId, pairs, opts),
      onDeletedToTrash: (workspaceId, deletedRelPaths, opts) =>
        this.handleFilesDeletedToTrash(workspaceId, deletedRelPaths, opts),
      onRestoredFromTrash: (workspaceId, restoredRelPath, trashRow, opts) =>
        this.handleFileRestoredFromTrash(workspaceId, restoredRelPath, trashRow, opts),
      onTrashPurged: (workspaceId, purgedRelPaths) => this.handleTrashPurged(workspaceId, purgedRelPaths),
      onPathsUndone: (workspaceId, touchedPaths) => this.handlePathsUndone(workspaceId, touchedPaths),
    };
  }

  private handleFilesRenamed(
    vaultId: string,
    pairs: ReadonlyArray<{ fromPath: string; toPath: string }>,
    opts: {
      actor: DocMutationActor;
      turnId?: string | null;
      chatId?: string | null;
      toolUseId?: string | null;
    },
  ): string[] {
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return [];
    }

    const movedPaths: string[] = [];

    for (const pair of pairs) {
      const fromSidecarRel = annotationSidecarRelPath(pair.fromPath);
      const toSidecarRel = annotationSidecarRelPath(pair.toPath);
      let fromSidecarAbs: string;
      let toSidecarAbs: string;
      try {
        fromSidecarAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, fromSidecarRel);
        toSidecarAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, toSidecarRel);
      } catch {
        continue;
      }

      if (fs.existsSync(fromSidecarAbs) && fs.lstatSync(fromSidecarAbs).isFile()) {
        const prevBytes = fs.readFileSync(fromSidecarAbs);
        let nextBytes = prevBytes;
        let parsedNext: NoteAnnotationSidecar | null = null;
        if (isValidUtf8Buffer(prevBytes)) {
          const parsed = parseAnnotationSidecarJson(prevBytes.toString('utf8'));
          if (parsed.ok) {
            const updated: NoteAnnotationSidecar = {
              ...parsed.sidecar,
              note: pair.toPath,
            };
            const serialized = serializeAnnotationSidecar(updated);
            nextBytes = Buffer.from(serialized, 'utf8');
            const reparsed = parseAnnotationSidecarJson(serialized);
            parsedNext = reparsed.ok ? reparsed.sidecar : updated;
          }
        }

        atomicWriteBuffer(toSidecarAbs, nextBytes);
        fs.rmSync(fromSidecarAbs, { force: true });
        pruneEmptyAnnotationDirs(path.dirname(fromSidecarAbs), vaultRealPath);

        this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
          relPath: toSidecarRel,
          fromRelPath: fromSidecarRel,
          prevBytes,
          nextBytes,
          actor: opts.actor,
          summary: `Moved annotation sidecar ${fromSidecarRel} → ${toSidecarRel}`,
        });

        movedPaths.push(fromSidecarRel, toSidecarRel);
        this.deleteIndexRowsForNote(vaultId, pair.fromPath);
        const nextSha = sha256Buffer(nextBytes);
        if (parsedNext) {
          this.upsertIndexForSidecar(vaultId, pair.toPath, nextSha, parsedNext);
        } else {
          this.markIndexInvalidForNote(vaultId, pair.toPath, nextSha);
        }
        this.emitAnnotationsChanged(vaultId, pair.fromPath, null);
        this.emitAnnotationsChanged(vaultId, pair.toPath, nextSha);
      }

      // Also move `.annotations/<note>.ink/*.json` if present.
      const fromInkDirRel = annotationInkDirRelPath(pair.fromPath);
      const toInkDirRel = annotationInkDirRelPath(pair.toPath);
      const fromInkDirAbs = path.join(vaultRealPath, ...fromInkDirRel.split('/'));
      if (isContained(vaultRealPath, fromInkDirAbs) && fs.existsSync(fromInkDirAbs)) {
        try {
          const inkStat = fs.lstatSync(fromInkDirAbs);
          if (!inkStat.isSymbolicLink() && inkStat.isDirectory()) {
            const dirents = fs.readdirSync(fromInkDirAbs, { withFileTypes: true });
            for (const d of dirents) {
              if (d.isSymbolicLink() || !d.isFile() || !d.name.endsWith('.json')) continue;
              const oldInkRel = `${fromInkDirRel}/${d.name}`;
              const newInkRel = `${toInkDirRel}/${d.name}`;
              const oldInkAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, oldInkRel);
              const newInkAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, newInkRel);
              const inkBytes = fs.readFileSync(oldInkAbs);
              atomicWriteBuffer(newInkAbs, inkBytes);
              fs.rmSync(oldInkAbs, { force: true });
              this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
                relPath: newInkRel,
                fromRelPath: oldInkRel,
                prevBytes: inkBytes,
                nextBytes: inkBytes,
                actor: opts.actor,
                summary: `Moved annotation ink ${oldInkRel} → ${newInkRel}`,
              });
              movedPaths.push(oldInkRel, newInkRel);
            }
            pruneEmptyAnnotationDirs(fromInkDirAbs, vaultRealPath);
          }
        } catch (err) {
          this.logger?.warn(
            { vaultId, fromInkDirRel, err: err instanceof Error ? err.message : String(err) },
            'failed moving annotation ink directory on rename',
          );
        }
      }
    }

    if (movedPaths.length > 0) {
      this.docWorkspaces.syncAnnotationsWatcher(vaultId);
    }

    return movedPaths;
  }

  private handleFilesDeletedToTrash(
    vaultId: string,
    deletedRelPaths: readonly string[],
    opts: {
      actor: DocMutationActor;
      turnId?: string | null;
      chatId?: string | null;
      toolUseId?: string | null;
    },
  ): void {
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return;
    }

    for (const noteRelPath of deletedRelPaths) {
      const sidecarRel = annotationSidecarRelPath(noteRelPath);
      try {
        const sidecarAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, sidecarRel);
        if (fs.existsSync(sidecarAbs) && fs.lstatSync(sidecarAbs).isFile()) {
          const bytes = fs.readFileSync(sidecarAbs);
          fs.rmSync(sidecarAbs, { force: true });
          pruneEmptyAnnotationDirs(path.dirname(sidecarAbs), vaultRealPath);
          this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
            relPath: sidecarRel,
            prevBytes: bytes,
            nextBytes: bytes,
            actor: opts.actor,
            summary: `Moved annotation sidecar to trash (${sidecarRel})`,
            tombstone: true,
          });
          this.deleteIndexRowsForNote(vaultId, noteRelPath);
          this.emitAnnotationsChanged(vaultId, noteRelPath, null);
        }
      } catch (err) {
        this.logger?.warn(
          { vaultId, sidecarRel, err: err instanceof Error ? err.message : String(err) },
          'failed moving annotation sidecar to trash',
        );
      }

      const inkDirRel = annotationInkDirRelPath(noteRelPath);
      const inkDirAbs = path.join(vaultRealPath, ...inkDirRel.split('/'));
      if (isContained(vaultRealPath, inkDirAbs) && fs.existsSync(inkDirAbs)) {
        try {
          const inkStat = fs.lstatSync(inkDirAbs);
          if (!inkStat.isSymbolicLink() && inkStat.isDirectory()) {
            const dirents = fs.readdirSync(inkDirAbs, { withFileTypes: true });
            for (const d of dirents) {
              if (d.isSymbolicLink() || !d.isFile() || !d.name.endsWith('.json')) continue;
              const inkRel = `${inkDirRel}/${d.name}`;
              const inkAbs = this.resolveSafeSidecarAbsPath(vaultRealPath, inkRel);
              const bytes = fs.readFileSync(inkAbs);
              fs.rmSync(inkAbs, { force: true });
              this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
                relPath: inkRel,
                prevBytes: bytes,
                nextBytes: bytes,
                actor: opts.actor,
                summary: `Moved annotation ink to trash (${inkRel})`,
                tombstone: true,
              });
            }
            pruneEmptyAnnotationDirs(inkDirAbs, vaultRealPath);
          }
        } catch (err) {
          this.logger?.warn(
            { vaultId, inkDirRel, err: err instanceof Error ? err.message : String(err) },
            'failed moving annotation ink files to trash',
          );
        }
      }
    }
  }

  private handleFileRestoredFromTrash(
    vaultId: string,
    restoredRelPath: string,
    trashRow: { id: string; turnId: string | null },
    opts: { actor: DocMutationActor },
  ): void {
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return;
    }

    const sidecarRel = annotationSidecarRelPath(restoredRelPath);
    const inkPrefix = `${annotationInkDirRelPath(restoredRelPath)}/`;
    const escapedInkPrefix = `${escapeSqlLikePrefix(inkPrefix)}%`;

    type TombstoneRow = { id: string; rel_path: string; sha256: string };
    let rows: TombstoneRow[] = [];
    if (trashRow.turnId) {
      rows = this.db
        .prepare(
          `SELECT id, rel_path, sha256 FROM doc_file_versions
           WHERE workspace_id = ? AND turn_id = ? AND tombstone = 1
             AND (rel_path = ? OR rel_path LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(vaultId, trashRow.turnId, sidecarRel, escapedInkPrefix) as TombstoneRow[];
    }
    if (rows.length === 0) {
      rows = this.db
        .prepare(
          `SELECT v.id, v.rel_path, v.sha256
           FROM doc_file_versions v
           INNER JOIN (
             SELECT rel_path, MAX(created_at) AS max_created
             FROM doc_file_versions
             WHERE workspace_id = ? AND (rel_path = ? OR rel_path LIKE ? ESCAPE '\\')
             GROUP BY rel_path
           ) latest
           ON v.rel_path = latest.rel_path AND v.created_at = latest.max_created
           WHERE v.workspace_id = ? AND v.tombstone = 1`,
        )
        .all(vaultId, sidecarRel, escapedInkPrefix, vaultId) as TombstoneRow[];
    }

    const restoredPaths = new Set<string>();
    for (const row of rows) {
      if (restoredPaths.has(row.rel_path)) continue;
      restoredPaths.add(row.rel_path);
      if (!isAnnotationSidecarOrInkPath(row.rel_path)) continue;
      let absPath: string;
      try {
        absPath = this.resolveSafeSidecarAbsPath(vaultRealPath, row.rel_path);
      } catch {
        continue;
      }
      // Do not clobber a sidecar that already exists on disk.
      if (fs.existsSync(absPath)) continue;
      const blob = this.docWorkspaces.readVersionBlobBytes(vaultId, row.sha256);
      if (!blob) continue;
      atomicWriteBuffer(absPath, blob);
      this.docWorkspaces.recordAnnotationSidecarVersion(vaultId, {
        relPath: row.rel_path,
        prevBytes: null,
        nextBytes: blob,
        actor: opts.actor,
        summary: `Restored annotation sidecar from trash (${row.rel_path})`,
        tombstone: false,
      });
    }

    if (restoredPaths.size > 0) {
      const read = this.readRawSidecar(vaultRealPath, restoredRelPath);
      this.syncIndexRowForRead(vaultId, restoredRelPath, read);
      this.docWorkspaces.syncAnnotationsWatcher(vaultId);
      this.emitAnnotationsChanged(vaultId, restoredRelPath, read.version);
    }
  }

  private handleTrashPurged(vaultId: string, purgedRelPaths: readonly string[]): void {
    const delExact = this.db.prepare('DELETE FROM doc_file_versions WHERE workspace_id = ? AND rel_path = ?');
    const delInk = this.db.prepare(
      "DELETE FROM doc_file_versions WHERE workspace_id = ? AND rel_path LIKE ? ESCAPE '\\'",
    );
    for (const relPath of purgedRelPaths) {
      delExact.run(vaultId, annotationSidecarRelPath(relPath));
      delInk.run(vaultId, `${escapeSqlLikePrefix(`${annotationInkDirRelPath(relPath)}/`)}%`);
    }
  }

  private handlePathsUndone(vaultId: string, touchedPaths: readonly string[]): void {
    let vaultRealPath: string;
    try {
      ({ vaultRealPath } = this.requireNotesVault(vaultId));
    } catch {
      return;
    }
    const notePaths = new Set<string>();
    for (const rel of touchedPaths) {
      const notePath = noteRelPathFromSidecarPath(rel);
      if (notePath) notePaths.add(notePath);
    }
    for (const notePath of notePaths) {
      const read = this.readRawSidecar(vaultRealPath, notePath);
      this.syncIndexRowForRead(vaultId, notePath, read);
      this.emitAnnotationsChanged(vaultId, notePath, read.version);
    }
  }
}

export function isNoteAnnotationsError(err: unknown): err is NoteAnnotationsError {
  return err instanceof NoteAnnotationsError;
}

export function assertAnnotationPathNotProtectedByOtherSegment(relPath: string): void {
  if (!isAnnotationSidecarOrInkPath(relPath)) {
    throw new DocWorkspaceValidationError(`Invalid annotation sidecar path: ${relPath}`);
  }
}
