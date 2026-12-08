import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isContained } from '../workspaces/index.js';

/**
 * Image MIME types allowed through a coding session's file route.
 *
 * Coding sessions run inside real git repositories that hold `.env` files,
 * keys, and source code, so this route serves strictly web-renderable images
 * (the exact set `artifact-refs.ts` embeds inline) and refuses every other
 * extension before touching the filesystem.
 */
const SESSION_IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

export function mimeTypeForSessionImage(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return SESSION_IMAGE_MIME[ext] ?? null;
}

export type ResolvedSessionImage =
  | {
      ok: true;
      filePath: string;
      mimeType: string;
      size: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404;
      code: 'bad_request' | 'forbidden' | 'not_found';
      message: string;
    };

export interface ResolveSessionImageOptions {
  /** Absolute path or cwd-relative path requested by the client. */
  requestedPath: string;
  /** Working directory of the coding session or saved conversation. */
  cwd: string;
  /**
   * Optional agent-specific artifact directory (for `agy`,
   * `~/.gemini/antigravity-cli/brain/<conversationId>`).
   */
  agyArtifactDir?: string | null;
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fsPromises.realpath(target);
  } catch {
    return null;
  }
}

function isUnderAny(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => candidate !== root && isContained(root, candidate));
}

/**
 * Resolve and authorize an image referenced in a coding session transcript.
 *
 * Containment is verified via `fs.realpath` + `isContained` (never prefix
 * matching) against the session's `cwd` and, for `agy` sessions, that
 * conversation's own artifact directory. Both the requested path and the
 * symlink-resolved target must carry an allowed image extension so symlinks
 * cannot expose non-image files and requests outside allowed roots never act
 * as a filesystem existence oracle.
 */
export async function resolveSessionImagePath(
  opts: ResolveSessionImageOptions,
): Promise<ResolvedSessionImage> {
  const trimmed = opts.requestedPath.trim();
  if (!trimmed || trimmed.includes('\0') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, status: 400, code: 'bad_request', message: 'Invalid file path.' };
  }

  // Reject non-image extensions up front so probes against `.env` or `/etc/passwd`
  // never distinguish missing from forbidden.
  if (!mimeTypeForSessionImage(trimmed)) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Only image files can be served from a session.',
    };
  }

  const realRoots: string[] = [];
  const lexicalRoots: string[] = [];

  const resolvedCwd = path.resolve(opts.cwd);
  lexicalRoots.push(resolvedCwd);
  const realCwd = await realpathOrNull(resolvedCwd);
  if (realCwd) realRoots.push(realCwd);

  if (opts.agyArtifactDir) {
    const resolvedArtifact = path.resolve(opts.agyArtifactDir);
    lexicalRoots.push(resolvedArtifact);
    const realArtifact = await realpathOrNull(resolvedArtifact);
    if (realArtifact) realRoots.push(realArtifact);
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedCwd, trimmed);

  let realTarget: string;
  try {
    realTarget = await fsPromises.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Only reveal 404 when the requested path is lexically inside an allowed root;
    // outside allowed roots always answer 403 so arbitrary paths cannot be probed.
    const inLexicalOrRealRoot =
      isUnderAny(lexicalRoots, candidate) || isUnderAny(realRoots, candidate);
    if (code === 'ENOENT' && inLexicalOrRealRoot) {
      return { ok: false, status: 404, code: 'not_found', message: 'Image not found.' };
    }
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Requested file is outside this session’s allowed directories.',
    };
  }

  if (!isUnderAny(realRoots, realTarget)) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Requested file is outside this session’s allowed directories.',
    };
  }

  const mimeType = mimeTypeForSessionImage(realTarget);
  if (!mimeType) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Only image files can be served from a session.',
    };
  }

  let stat: fs.Stats;
  try {
    stat = await fsPromises.stat(realTarget);
  } catch {
    return { ok: false, status: 404, code: 'not_found', message: 'Image not found.' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, code: 'bad_request', message: 'Requested path is not a file.' };
  }

  return { ok: true, filePath: realTarget, mimeType, size: stat.size };
}
