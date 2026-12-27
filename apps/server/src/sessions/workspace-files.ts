import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  clampWorkspaceFileMaxBytes,
  clampWorkspaceFilesLimit,
  WORKSPACE_FILES_MAX_DEPTH,
  type WorkspaceFileEntry,
  type WorkspaceFileListResponse,
  type WorkspaceFilePreviewResponse,
} from '@pocketagent/protocol';
import { openNoFollowAsync } from '../fs-safe.js';
import type { SessionManager } from './manager.js';
import { isContained, type WorkspaceRegistry } from '../workspaces/index.js';

export type WorkspaceFileErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'bad_request'
  | 'binary_file';

export class WorkspaceFileError extends Error {
  override readonly name = 'WorkspaceFileError';

  constructor(
    readonly code: WorkspaceFileErrorCode,
    readonly statusCode: 400 | 403 | 404 | 415,
    message: string,
  ) {
    super(message);
  }
}

export interface WorkspaceFilesDeps {
  workspaces: Pick<WorkspaceRegistry, 'resolveWorkspacePath' | 'getRoots'>;
}

export interface SessionWorkspaceFilesDeps extends WorkspaceFilesDeps {
  sessions: Pick<SessionManager, 'find'>;
}

/** Directories skipped by default when listing a repository tree. */
export const DEFAULT_SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
]);

/** Non-secret `.env.*` template basenames explicitly permitted for read-only viewing. */
const ALLOWED_ENV_TEMPLATE_NAMES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
]);

const BLOCKED_SECRET_BASENAMES: ReadonlySet<string> = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  '.dockercfg',
  '.git-credentials',
  '.credentials',
  '.credentials.json',
  'credentials.json',
  '.secrets',
  '.secrets.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  '.vault-token',
  'master.key',
  'id_rsa',
  'id_ed25519',
  'id_ed25519_sk',
  'id_ecdsa',
  'id_ecdsa_sk',
  'id_dsa',
]);

/** Secondary `.env.<suffix>` patterns (e.g. `prod.env.local`, `app.env.prod`) that never match source extensions like `.env.ts`. */
const BLOCKED_ENV_QUALIFIED_RE =
  /\.env\.(local|dev|development|prod|production|staging|stage|test|secret|secrets|private|live|override|bak|backup)$/i;

const BLOCKED_SECRET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.p8',
]);

const KNOWN_BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.icns',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.avif',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.o',
  '.obj',
  '.class',
  '.jar',
  '.pyc',
  '.pyo',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.flac',
  '.caf',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.dmg',
  '.iso',
  '.bin',
  '.docx',
  '.xlsx',
  '.pptx',
]);

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  '.swift': 'swift',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.json': 'json',
  '.jsonc': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.sql': 'sql',
  '.css': 'css',
  '.scss': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.plist': 'xml',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.m': 'objc',
  '.mm': 'objc',
  '.java': 'java',
  '.kt': 'kotlin',
  '.rb': 'ruby',
  '.php': 'php',
  '.graphql': 'graphql',
  '.proto': 'protobuf',
  '.dockerfile': 'dockerfile',
  '.ini': 'ini',
  '.conf': 'ini',
  '.txt': 'text',
  '.log': 'text',
};

export function inferCodeLanguage(filePath: string): string | null {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  if (base === 'package.swift' || base === 'podfile' || base === 'fastfile') {
    return base === 'package.swift' ? 'swift' : 'ruby';
  }
  const ext = path.posix.extname(base);
  return LANGUAGE_BY_EXT[ext] ?? null;
}

/**
 * Validates a caller-supplied relative workspace path.
 *
 * Rejects NUL/control characters, backslashes, absolute paths, and `.` / `..`
 * traversal segments before touching the filesystem.
 */
function normalizeRelativePath(raw: string | undefined, opts: { allowEmpty: boolean }): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    if (opts.allowEmpty) return '';
    throw new WorkspaceFileError('bad_request', 400, 'Missing required path query parameter.');
  }
  if (trimmed.includes('\0') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new WorkspaceFileError('bad_request', 400, 'Invalid file path.');
  }
  if (trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new WorkspaceFileError('forbidden', 403, 'Path must be relative to the workspace root.');
  }
  const segments = trimmed.split('/');
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg === '') continue;
    if (seg === '.' || seg === '..') {
      throw new WorkspaceFileError('forbidden', 403, 'Path traversal is not allowed.');
    }
    clean.push(seg);
  }
  if (clean.length === 0) {
    if (opts.allowEmpty) return '';
    throw new WorkspaceFileError('bad_request', 400, 'Missing required path query parameter.');
  }
  return clean.join('/');
}

/**
 * Policy check blocking secret files (`.env`, `.env.*`, private keys, `.git/`
 * internals, etc.) unless explicitly permitted (such as `.env.example`).
 *
 * Checked on BOTH the requested relative path AND the symlink-resolved path
 * so symlinks pointing at `.env` cannot bypass the check, and checked before
 * `realpath` so probing `.env` never reveals whether it exists.
 */
export function isBlockedWorkspaceFilePath(relPath: string): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') return true;
  }

  // Block `.aws/credentials`, `.docker/config.json`, or `.ssh/*` private key files inside a repo.
  for (let i = 0; i < segments.length - 1; i += 1) {
    const dir = segments[i]!.toLowerCase();
    const next = segments[i + 1]!.toLowerCase();
    if (dir === '.aws' && (next === 'credentials' || next === 'config')) return true;
    if (dir === '.docker' && next === 'config.json') return true;
    if (dir === '.ssh') return true;
  }

  const base = segments[segments.length - 1]!.toLowerCase();
  if (ALLOWED_ENV_TEMPLATE_NAMES.has(base)) {
    return false;
  }
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.env') ||
    BLOCKED_ENV_QUALIFIED_RE.test(base)
  ) {
    return true;
  }
  if (BLOCKED_SECRET_BASENAMES.has(base)) {
    return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) {
    return true;
  }
  const ext = path.posix.extname(base);
  if (BLOCKED_SECRET_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

export function isKnownBinaryExtension(filePath: string): boolean {
  const ext = path.posix.extname(filePath.replace(/\\/g, '/')).toLowerCase();
  return KNOWN_BINARY_EXTENSIONS.has(ext);
}

/**
 * Detects binary content in a file prefix buffer (up to 8 KiB).
 * Rejects any NUL byte or excessive non-whitespace ASCII control bytes.
 */
export function looksBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  if (sampleLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const byte = buf[i]!;
    if (byte === 0) return true;
    // Allow TAB (9), LF (10), VT (11), FF (12), CR (13), ESC (27).
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.3;
}

/**
 * Slice a UTF-8 buffer to at most `maxBytes` without splitting a trailing
 * multi-byte UTF-8 sequence.
 */
function decodeUtf8Head(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) {
    return buf.toString('utf8');
  }
  let end = maxBytes;
  // Walk back across any UTF-8 continuation bytes (`10xxxxxx`) to find the
  // start of the potentially cut character.
  let startOfLast = end - 1;
  while (startOfLast >= 0 && (buf[startOfLast]! & 0xc0) === 0x80) {
    startOfLast -= 1;
  }
  if (startOfLast >= 0) {
    const lead = buf[startOfLast]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (startOfLast + expectedLen > end) {
      end = startOfLast;
    }
  }
  return buf.subarray(0, end).toString('utf8');
}

function isInsideRegisteredRoots(
  workspaces: Pick<WorkspaceRegistry, 'getRoots'>,
  canonicalPath: string,
): boolean {
  return workspaces.getRoots().some((root) => isContained(root, canonicalPath));
}

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).replace(/\\/g, '/');
}

function extensionWithoutDot(name: string): string | null {
  const ext = path.posix.extname(name).toLowerCase();
  return ext.length > 1 ? ext.slice(1) : null;
}

function sortEntries(entries: WorkspaceFileEntry[], recursive: boolean): WorkspaceFileEntry[] {
  return entries.sort((a, b) => {
    if (!recursive && a.kind !== b.kind) {
      return a.kind === 'dir' ? -1 : 1;
    }
    return a.path.localeCompare(b.path);
  });
}

export interface ListWorkspaceFilesOptions {
  relPath?: string;
  recursive?: boolean;
  limit?: number;
}

/**
 * PA-395: Read-only directory listing strictly contained inside a registered
 * workspace root via `resolveWorkspacePath` + `fs.realpath` + `isContained`.
 *
 * Skips `.git/` and `node_modules/` by default, skips symlinks that escape the
 * workspace root, never recurses into symlinked directories, and caps the
 * returned entry count.
 */
export async function listWorkspaceFiles(
  deps: WorkspaceFilesDeps,
  rawCwd: string,
  opts: ListWorkspaceFilesOptions = {},
): Promise<WorkspaceFileListResponse> {
  const root = await deps.workspaces.resolveWorkspacePath(rawCwd);
  const relDir = normalizeRelativePath(opts.relPath, { allowEmpty: true });

  if (relDir && isBlockedWorkspaceFilePath(relDir)) {
    throw new WorkspaceFileError('forbidden', 403, 'Access to this directory is not allowed.');
  }

  const candidateDir = relDir ? path.resolve(root, relDir) : root;
  if (candidateDir !== root && !isContained(root, candidateDir)) {
    throw new WorkspaceFileError('forbidden', 403, 'Requested directory escapes the workspace root.');
  }

  let realDir: string;
  try {
    realDir = await fsp.realpath(candidateDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError('not_found', 404, 'Directory not found.');
    }
    throw new WorkspaceFileError('forbidden', 403, 'Directory is not accessible.');
  }

  if (
    (realDir !== root && !isContained(root, realDir)) ||
    !isInsideRegisteredRoots(deps.workspaces, realDir)
  ) {
    throw new WorkspaceFileError('forbidden', 403, 'Requested directory escapes the workspace root.');
  }

  const realRelDir = realDir === root ? '' : toPosixRelative(root, realDir);
  if (realRelDir && isBlockedWorkspaceFilePath(realRelDir)) {
    throw new WorkspaceFileError('forbidden', 403, 'Access to this directory is not allowed.');
  }

  let dirStat: fs.Stats;
  try {
    dirStat = await fsp.stat(realDir);
  } catch {
    throw new WorkspaceFileError('not_found', 404, 'Directory not found.');
  }
  if (!dirStat.isDirectory()) {
    throw new WorkspaceFileError('bad_request', 400, 'Requested path is not a directory.');
  }

  const limit = clampWorkspaceFilesLimit(opts.limit);
  const recursive = opts.recursive === true;
  const entries: WorkspaceFileEntry[] = [];
  let truncated = false;

  const visitDir = async (currentAbs: string, currentRel: string, depth: number): Promise<void> => {
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    // Deterministic order before capping so truncation is stable.
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    const subdirsToRecurse: { abs: string; rel: string }[] = [];

    for (const dirent of dirents) {
      const name = dirent.name;
      if (DEFAULT_SKIPPED_DIRS.has(name)) continue;

      const entryRel = currentRel ? `${currentRel}/${name}` : name;
      if (isBlockedWorkspaceFilePath(entryRel)) continue;

      const entryAbs = path.join(currentAbs, name);

      let kind: 'file' | 'dir';
      let stat: fs.Stats;
      let isSymlink = false;

      if (dirent.isSymbolicLink()) {
        isSymlink = true;
        let realEntry: string;
        try {
          realEntry = await fsp.realpath(entryAbs);
        } catch {
          // Broken symlink — skip cleanly.
          continue;
        }
        if (
          realEntry === root ||
          !isContained(root, realEntry) ||
          !isInsideRegisteredRoots(deps.workspaces, realEntry)
        ) {
          // Symlink escapes workspace root — never list or traverse.
          continue;
        }
        const resolvedRel = toPosixRelative(root, realEntry);
        if (isBlockedWorkspaceFilePath(resolvedRel)) continue;
        try {
          stat = await fsp.stat(realEntry);
        } catch {
          continue;
        }
        if (stat.isDirectory()) kind = 'dir';
        else if (stat.isFile()) kind = 'file';
        else continue;
      } else if (dirent.isDirectory()) {
        kind = 'dir';
        try {
          stat = await fsp.lstat(entryAbs);
        } catch {
          continue;
        }
      } else if (dirent.isFile()) {
        kind = 'file';
        try {
          stat = await fsp.lstat(entryAbs);
        } catch {
          continue;
        }
      } else {
        // Ignore sockets, FIFOs, block/char devices.
        continue;
      }

      if (entries.length >= limit) {
        truncated = true;
        return;
      }

      entries.push({
        path: entryRel,
        name,
        kind,
        size: kind === 'file' ? stat.size : null,
        mtimeMs: Number.isFinite(stat.mtimeMs) ? Math.trunc(stat.mtimeMs) : null,
        extension: kind === 'file' ? extensionWithoutDot(name) : null,
      });

      if (recursive && kind === 'dir' && !isSymlink && depth < WORKSPACE_FILES_MAX_DEPTH) {
        subdirsToRecurse.push({ abs: entryAbs, rel: entryRel });
      }
    }

    if (recursive) {
      for (const sub of subdirsToRecurse) {
        if (truncated) return;
        await visitDir(sub.abs, sub.rel, depth + 1);
      }
    }
  };

  await visitDir(realDir, realRelDir, 0);

  return {
    cwd: root,
    path: realRelDir,
    entries: sortEntries(entries, recursive),
    truncated,
  };
}

export interface ReadWorkspaceFilePreviewOptions {
  relPath: string;
  maxBytes?: number;
}

/**
 * PA-395: Read-only bounded UTF-8 text preview (<= 256 KiB) strictly contained
 * inside a registered workspace root via `resolveWorkspacePath` + `fs.realpath`
 * + `isContained` + `openNoFollowAsync`.
 *
 * Rejects path traversal, symlinks escaping the workspace, secret `.env`/key
 * files (403), and binary files (415).
 */
export async function readWorkspaceFilePreview(
  deps: WorkspaceFilesDeps,
  rawCwd: string,
  opts: ReadWorkspaceFilePreviewOptions,
): Promise<WorkspaceFilePreviewResponse> {
  const root = await deps.workspaces.resolveWorkspacePath(rawCwd);
  const relPath = normalizeRelativePath(opts.relPath, { allowEmpty: false });

  // Block secret files before touching the filesystem so probing `.env` never
  // distinguishes missing from forbidden.
  if (isBlockedWorkspaceFilePath(relPath)) {
    throw new WorkspaceFileError(
      'forbidden',
      403,
      'Access to secret or protected files is not permitted.',
    );
  }

  const candidate = path.resolve(root, relPath);
  if (candidate === root || !isContained(root, candidate)) {
    throw new WorkspaceFileError('forbidden', 403, 'Requested file escapes the workspace root.');
  }

  let realTarget: string;
  try {
    realTarget = await fsp.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError('not_found', 404, 'File not found.');
    }
    throw new WorkspaceFileError('forbidden', 403, 'File is not accessible.');
  }

  if (
    realTarget === root ||
    !isContained(root, realTarget) ||
    !isInsideRegisteredRoots(deps.workspaces, realTarget)
  ) {
    throw new WorkspaceFileError('forbidden', 403, 'Requested file escapes the workspace root.');
  }

  const resolvedRelPath = toPosixRelative(root, realTarget);
  if (isBlockedWorkspaceFilePath(resolvedRelPath)) {
    throw new WorkspaceFileError(
      'forbidden',
      403,
      'Access to secret or protected files is not permitted.',
    );
  }

  if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(resolvedRelPath)) {
    throw new WorkspaceFileError('binary_file', 415, 'Binary files cannot be previewed as text.');
  }

  const maxBytes = clampWorkspaceFileMaxBytes(opts.maxBytes);

  // Pre-check that the resolved target is a regular file before opening so
  // non-regular files (FIFOs/named pipes, sockets, device nodes, directories)
  // are rejected immediately and never block an I/O thread.
  let preStat: fs.Stats;
  try {
    preStat = await fsp.lstat(realTarget);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkspaceFileError('not_found', 404, 'File not found.');
    }
    throw new WorkspaceFileError('forbidden', 403, 'File is not accessible.');
  }
  if (!preStat.isFile()) {
    throw new WorkspaceFileError('bad_request', 400, 'Requested path is not a regular file.');
  }

  // Open with O_NONBLOCK (where supported on POSIX) in addition to O_NOFOLLOW
  // so even a TOCTOU swap to a FIFO between lstat and open cannot block a thread.
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fh: fsp.FileHandle;
  try {
    fh = await openNoFollowAsync(realTarget, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WorkspaceFileError('not_found', 404, 'File not found.');
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      throw new WorkspaceFileError('forbidden', 403, 'File is not accessible.');
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw new WorkspaceFileError('bad_request', 400, 'Requested path is not a regular file.');
    }
    throw new WorkspaceFileError('bad_request', 400, 'Could not open requested file.');
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new WorkspaceFileError('bad_request', 400, 'Requested path is not a regular file.');
    }

    const toRead = Math.min(stat.size, maxBytes + 1);
    const buffer = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await fh.read(buffer, totalRead, toRead - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    const slice = buffer.subarray(0, totalRead);
    if (looksBinaryBuffer(slice)) {
      throw new WorkspaceFileError('binary_file', 415, 'Binary files cannot be previewed as text.');
    }

    const truncated = stat.size > maxBytes || totalRead > maxBytes;
    const content = truncated ? decodeUtf8Head(slice, maxBytes) : slice.toString('utf8');
    const lineCount = content.length === 0 ? 0 : content.split('\n').length;

    return {
      cwd: root,
      path: relPath,
      name: path.posix.basename(relPath),
      size: stat.size,
      language: inferCodeLanguage(relPath),
      content,
      truncated,
      lineCount,
      mtimeMs: Number.isFinite(stat.mtimeMs) ? Math.trunc(stat.mtimeMs) : 0,
    };
  } finally {
    await fh.close().catch(() => {
      /* ignore close errors */
    });
  }
}

export async function listSessionWorkspaceFiles(
  deps: SessionWorkspaceFilesDeps,
  sessionId: string,
  opts: ListWorkspaceFilesOptions = {},
): Promise<WorkspaceFileListResponse> {
  const info = deps.sessions.find(sessionId);
  if (!info) {
    throw new WorkspaceFileError('not_found', 404, `No session ${sessionId}.`);
  }
  return listWorkspaceFiles(deps, info.cwd, opts);
}

export async function readSessionWorkspaceFilePreview(
  deps: SessionWorkspaceFilesDeps,
  sessionId: string,
  opts: ReadWorkspaceFilePreviewOptions,
): Promise<WorkspaceFilePreviewResponse> {
  const info = deps.sessions.find(sessionId);
  if (!info) {
    throw new WorkspaceFileError('not_found', 404, `No session ${sessionId}.`);
  }
  return readWorkspaceFilePreview(deps, info.cwd, opts);
}
