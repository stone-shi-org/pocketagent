import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { SESSION_ATTACHMENTS_DIR } from '../attachments/index.js';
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

/**
 * PA-236: Extensions allowed for download from `<cwd>/.pocketagent/attachments/`.
 * Kept intentionally narrow (HTML session exports only) so this route can never
 * be turned into a generic workspace file reader.
 */
const SESSION_ATTACHMENT_DOWNLOAD_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
};

export type ResolvedSessionAttachmentDownload =
  | {
      ok: true;
      filePath: string;
      filename: string;
      mimeType: string;
      size: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404;
      code: 'bad_request' | 'forbidden' | 'not_found';
      message: string;
    };

/**
 * Resolve and authorize a downloadable exported file strictly inside
 * `<cwd>/.pocketagent/attachments/`.
 *
 * Refuses path separators, traversal segments, hidden dotfiles, symlinks along
 * the directory chain or target file, and non-HTML extensions.
 */
export async function resolveSessionAttachmentDownload(opts: {
  cwd: string;
  filename: string;
}): Promise<ResolvedSessionAttachmentDownload> {
  const name = opts.filename.trim();
  if (
    !name ||
    name.includes('\0') ||
    /[\u0000-\u001f\u007f]/.test(name) ||
    name.includes('/') ||
    name.includes('\\') ||
    name.startsWith('.') ||
    name === '..'
  ) {
    return { ok: false, status: 400, code: 'bad_request', message: 'Invalid attachment filename.' };
  }

  const ext = path.extname(name).toLowerCase();
  const mimeType = SESSION_ATTACHMENT_DOWNLOAD_MIME[ext];
  if (!mimeType) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Only exported HTML files can be downloaded from session attachments.',
    };
  }

  const realCwd = await realpathOrNull(path.resolve(opts.cwd));
  if (!realCwd) {
    return { ok: false, status: 404, code: 'not_found', message: 'Session directory not found.' };
  }

  // Walk each segment of `.pocketagent/attachments` without following symlinks.
  let current = realCwd;
  for (const segment of SESSION_ATTACHMENTS_DIR.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    let segStat: fs.Stats;
    try {
      segStat = await fsPromises.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, status: 404, code: 'not_found', message: 'Exported file not found.' };
      }
      return { ok: false, status: 403, code: 'forbidden', message: 'Attachment directory is not accessible.' };
    }
    if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden',
        message: 'Session attachments directory is not a plain directory.',
      };
    }
  }

  const realAttachDir = await realpathOrNull(current);
  if (!realAttachDir || !isContained(realCwd, realAttachDir)) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Session attachments directory is outside the session root.',
    };
  }

  const candidate = path.join(realAttachDir, name);
  let targetLstat: fs.Stats;
  try {
    targetLstat = await fsPromises.lstat(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, status: 404, code: 'not_found', message: 'Exported file not found.' };
    }
    return { ok: false, status: 403, code: 'forbidden', message: 'Exported file is not accessible.' };
  }

  if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Exported file must be a regular file.' };
  }

  const realTarget = await realpathOrNull(candidate);
  if (!realTarget || path.dirname(realTarget) !== realAttachDir) {
    return {
      ok: false,
      status: 403,
      code: 'forbidden',
      message: 'Requested file is outside the session attachments directory.',
    };
  }

  return {
    ok: true,
    filePath: realTarget,
    filename: path.basename(realTarget),
    mimeType,
    size: targetLstat.size,
  };
}
