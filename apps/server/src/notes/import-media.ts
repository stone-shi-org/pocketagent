import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasWindowsUnsafeFilenameSegment } from '@pocketagent/protocol';
import {
  isHiddenWorkspacePath,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import {
  DEFAULT_SAFE_FETCH_TIMEOUT_MS,
  SafeFetchError,
  normalizeTrustedOrigin,
  safeFetch,
  type SafeFetchDnsLookup,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../net/safe-fetch.js';
import { isContained } from '../workspaces/index.js';
import {
  isObsidianPath,
  type ObsidianNewLinkFormat,
} from './obsidian-config.js';

/**
 * PA-342 (Knowledge Import, Phase 3): Local image downloader and
 * content-addressed attachment lander for approved import items.
 *
 * Security & durability invariants:
 * - Runs ONLY during materialization of `approved` items whose chosen category
 *   has `downloadImages: true` (never during feed staging or triage).
 * - Fetches images strictly via `net/safe-fetch.ts` (passing opt-in
 *   `POCKETAGENT_TRUSTED_FEED_ORIGINS`) and attaches the source's encrypted
 *   bearer token ONLY when the image URL shares the source's exact initial
 *   origin (never cross-origin, and `safe-fetch.ts` strips `Authorization` on
 *   cross-origin redirects as a second defense layer).
 * - Enforces bounded concurrency (default 3), per-image byte cap (default 5 MiB),
 *   per-note image count cap (default 30), and strict image MIME + magic-byte
 *   validation (`image/webp`, `image/png`, `image/jpeg`, `image/gif`).
 * - Network downloads (`downloadImportImages`) run strictly OUTSIDE
 *   `NotesSyncService.withVaultWriteLock`; disk landing (`landImportImageToVault`)
 *   runs briefly inside `withVaultWriteLock` + `withFileMutationLock` using
 *   `openNoFollow` (`O_CREAT | O_EXCL`), `fs.realpath` containment, and
 *   refusing `.obsidian/`, `.annotations/`, `.git/`, `.pocketagent-notes/`, and
 *   any hidden dot-folder or symlink.
 * - Content-addressed by `sha256`: lands into `<attachmentFolder>/imports/<sha256[:16]>.<ext>`
 *   and reuses existing identical-hash files without duplicating bytes.
 */

export const DEFAULT_IMPORT_MEDIA_CONCURRENCY = 3;
export const DEFAULT_IMPORT_MEDIA_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_IMPORT_MEDIA_MAX_IMAGES_PER_NOTE = 30;
export const DEFAULT_IMPORT_MEDIA_TIMEOUT_MS = DEFAULT_SAFE_FETCH_TIMEOUT_MS;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const MAX_OBSIDIAN_APP_JSON_BYTES = 64 * 1024;

export type AllowedImportImageMime = 'image/webp' | 'image/png' | 'image/jpeg' | 'image/gif';
export type AllowedImportImageExt = 'webp' | 'png' | 'jpg' | 'gif';

const ALLOWED_DECLARED_IMAGE_MIMES = new Set<string>([
  'image/webp',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'application/octet-stream',
  'binary/octet-stream',
]);

export type ImportMediaErrorCode = 'forbidden' | 'invalid_path' | 'conflict';

export class ImportMediaError extends Error {
  override readonly name = 'ImportMediaError';
  constructor(
    message: string,
    readonly code: ImportMediaErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface DetectedImageFormat {
  mime: AllowedImportImageMime;
  ext: AllowedImportImageExt;
}

/**
 * Validates downloaded image bytes against strict magic-byte signatures AND
 * optional declared `Content-Type`. Only WebP, PNG, JPEG, and GIF are accepted
 * (refusing SVG, HTML, JSON, PDF, and arbitrary binaries).
 */
export function detectAllowedImageFormat(
  bytes: Buffer,
  declaredContentType?: string | null,
): DetectedImageFormat | null {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3) return null;

  if (declaredContentType) {
    const normalizedCt = declaredContentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (normalizedCt && !ALLOWED_DECLARED_IMAGE_MIMES.has(normalizedCt)) {
      return null;
    }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }

  return null;
}

/**
 * Reads the raw `attachmentFolderPath` string from `.obsidian/app.json`
 * strictly read-only (`O_RDONLY | O_NOFOLLOW` under containment) so forbidden
 * settings (e.g. `.obsidian/media`, `.annotations/media`, `.git/media`,
 * `.pocketagent-notes/media`) can be refused explicitly rather than silently
 * redirected. Returns `''` when `.obsidian/app.json` or the field is absent.
 */
export function readRawObsidianAttachmentFolderPath(vaultRealRoot: string): string {
  const obsidianDir = path.join(vaultRealRoot, '.obsidian');
  let obsidianReal: string;
  try {
    obsidianReal = fs.realpathSync(obsidianDir);
  } catch {
    return '';
  }
  if (!isContained(vaultRealRoot, obsidianReal)) return '';

  const appJsonPath = path.join(obsidianReal, 'app.json');
  let fd: number;
  try {
    fd = openNoFollow(appJsonPath, fs.constants.O_RDONLY);
  } catch {
    return '';
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_OBSIDIAN_APP_JSON_BYTES) {
      return '';
    }
    const buf = Buffer.allocUnsafe(stat.size);
    const n = fs.readSync(fd, buf, 0, stat.size, 0);
    const parsed: unknown = JSON.parse(buf.subarray(0, n).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const raw = (parsed as Record<string, unknown>).attachmentFolderPath;
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  } finally {
    fs.closeSync(fd);
  }
}

function validateSafeRelativeDir(relDir: string, label: string): string {
  if (!relDir) return '';
  if (CONTROL_CHARS_RE.test(relDir) || relDir.includes('\0') || relDir.includes('\\')) {
    throw new ImportMediaError(`Refusing unsafe ${label} "${relDir}".`, 'forbidden', 403);
  }
  if (relDir.startsWith('/') || relDir.endsWith('/')) {
    throw new ImportMediaError(`Refusing invalid ${label} "${relDir}".`, 'forbidden', 403);
  }
  if (
    isObsidianPath(relDir) ||
    isProtectedWorkspacePath(relDir) ||
    isHiddenWorkspacePath(relDir)
  ) {
    throw new ImportMediaError(
      `Refusing to land imported media inside protected or hidden folder "${relDir}".`,
      'forbidden',
      403,
    );
  }
  const segments = relDir.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new ImportMediaError(
        `Refusing unsafe segment "${seg}" in ${label}.`,
        'forbidden',
        403,
      );
    }
    if (hasWindowsUnsafeFilenameSegment(seg)) {
      throw new ImportMediaError(
        `Refusing Windows-unsafe segment "${seg}" in ${label}.`,
        'forbidden',
        403,
      );
    }
  }
  return segments.join('/');
}

/**
 * Resolves the `<attachmentFolder>/imports` vault-relative directory respecting
 * Obsidian's four `attachmentFolderPath` conventions while strictly refusing
 * `.obsidian/`, `.annotations/`, `.git/`, `.pocketagent-notes/`, hidden
 * dot-folders, path traversal, and Windows-unsafe segments.
 */
export function resolveImportMediaDir(attachmentFolderPath: string, noteDir: string): string {
  const cleanNoteDir = noteDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (cleanNoteDir) {
    validateSafeRelativeDir(cleanNoteDir, 'note directory');
  }

  const raw = attachmentFolderPath.trim();
  if (CONTROL_CHARS_RE.test(raw) || raw.includes('\0') || raw.includes('\\')) {
    throw new ImportMediaError(
      'Refusing unsafe attachmentFolderPath containing control characters or backslashes.',
      'forbidden',
      403,
    );
  }

  let baseDir = '';
  if (!raw || raw === '/') {
    baseDir = '';
  } else if (raw === '.' || raw === './') {
    baseDir = cleanNoteDir;
  } else if (raw.startsWith('./')) {
    const sub = raw.slice(2).replace(/^\/+|\/+$/g, '');
    if (sub) {
      validateSafeRelativeDir(sub, 'attachmentFolderPath');
      baseDir = cleanNoteDir ? `${cleanNoteDir}/${sub}` : sub;
    } else {
      baseDir = cleanNoteDir;
    }
  } else {
    const cleaned = raw.replace(/^\/+|\/+$/g, '');
    baseDir = validateSafeRelativeDir(cleaned, 'attachmentFolderPath');
  }

  const importsDir = baseDir ? `${baseDir}/imports` : 'imports';
  return validateSafeRelativeDir(importsDir, 'import media directory');
}

function encodePosixPathSegments(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) =>
      seg === '.' || seg === '..'
        ? seg
        : encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'),
    )
    .join('/');
}

function relativePosixPath(fromDir: string, toPath: string): string {
  if (!fromDir) return toPath;
  const rel = path.posix.relative(fromDir, toPath);
  return rel || path.posix.basename(toPath);
}

/**
 * Formats an Obsidian image embed respecting `.obsidian/app.json`'s `linkStyle`
 * (`![[...]]` vs Markdown `![...](...)`) and `newLinkFormat`.
 */
export function formatImportImageEmbed(opts: {
  relPath: string;
  noteDir: string;
  linkStyle: 'wikilink' | 'markdown';
  linkFormat: ObsidianNewLinkFormat;
  isBasenameUnique?: boolean;
}): string {
  const fileName = path.posix.basename(opts.relPath);
  if (opts.linkStyle === 'markdown') {
    const target =
      opts.linkFormat === 'absolute'
        ? opts.relPath
        : relativePosixPath(opts.noteDir, opts.relPath);
    return `![${fileName}](${encodePosixPathSegments(target)})`;
  }
  if (opts.linkFormat === 'absolute') {
    return `![[${opts.relPath}]]`;
  }
  if (opts.linkFormat === 'relative') {
    return `![[${relativePosixPath(opts.noteDir, opts.relPath)}]]`;
  }
  // shortest (Obsidian default): content-addressed `<sha256[:16]>.<ext>` basenames are unique.
  return opts.isBasenameUnique !== false ? `![[${fileName}]]` : `![[${opts.relPath}]]`;
}

export interface DownloadedImportImage {
  sourceUrl: string;
  bytes: Buffer;
  sha256: string;
  mime: AllowedImportImageMime;
  ext: AllowedImportImageExt;
  defaultFileName: string;
}

export interface FailedImportImage {
  url: string;
  reason: string;
}

export interface DownloadImportImagesOptions {
  safeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchDnsLookup;
  trustedOrigins?: ReadonlySet<string> | readonly string[];
  /**
   * Exact initial origin (`scheme://host[:port]`) of the configured feed source.
   * `bearerToken` is attached ONLY when an image URL's origin matches this exact
   * origin (e.g. `http://zhihu-bridge:8090/media/...`).
   */
  sourceInitialOrigin?: string | null;
  bearerToken?: string | null;
  concurrency?: number;
  maxBytes?: number;
  maxImagesPerNote?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DownloadImportImagesResult {
  downloaded: DownloadedImportImage[];
  failed: FailedImportImage[];
  missingImages: number;
}

function toTrustedOriginSet(
  raw?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | undefined {
  if (!raw) return undefined;
  const set = new Set<string>();
  for (const origin of raw) {
    set.add(normalizeTrustedOrigin(origin));
  }
  return set.size > 0 ? set : undefined;
}

/**
 * Phase A (UNLOCKED / network): downloads candidate image URLs via
 * `safe-fetch.ts` with bounded concurrency, byte caps, per-note count caps,
 * strict same-origin bearer auth, and MIME + magic-byte validation.
 * Non-fatal failures are counted in `missingImages` rather than throwing.
 */
export async function downloadImportImages(
  urls: readonly string[],
  opts: DownloadImportImagesOptions = {},
): Promise<DownloadImportImagesResult> {
  const fetchImpl = opts.safeFetchImpl ?? safeFetch;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? DEFAULT_IMPORT_MEDIA_CONCURRENCY));
  const maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_IMPORT_MEDIA_MAX_BYTES);
  const maxImages = Math.max(
    0,
    opts.maxImagesPerNote ?? DEFAULT_IMPORT_MEDIA_MAX_IMAGES_PER_NOTE,
  );
  const timeoutMs = opts.timeoutMs ?? DEFAULT_IMPORT_MEDIA_TIMEOUT_MS;
  const trustedOrigins = toTrustedOriginSet(opts.trustedOrigins);

  let normalizedSourceOrigin: string | null = null;
  if (opts.sourceInitialOrigin) {
    try {
      normalizedSourceOrigin = new URL(opts.sourceInitialOrigin).origin;
    } catch {
      normalizedSourceOrigin = null;
    }
  }

  // Deduplicate URLs in encounter order.
  const uniqueUrls: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueUrls.push(trimmed);
  }

  const toFetch = uniqueUrls.slice(0, maxImages);
  const overflow = uniqueUrls.slice(maxImages);

  const downloaded: Array<DownloadedImportImage | null> = new Array(toFetch.length).fill(null);
  const failed: FailedImportImage[] = [];

  for (const skippedUrl of overflow) {
    failed.push({
      url: skippedUrl,
      reason: `Exceeded per-note image limit (${maxImages}).`,
    });
  }

  if (opts.signal?.aborted) {
    throw new SafeFetchError('aborted', 'Image download aborted.');
  }

  let nextIdx = 0;
  let aborted = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (opts.signal?.aborted) {
        aborted = true;
        return;
      }
      const idx = nextIdx++;
      if (idx >= toFetch.length) return;
      const imgUrl = toFetch[idx]!;

      let parsedImgUrl: URL;
      try {
        parsedImgUrl = new URL(imgUrl);
      } catch {
        failed.push({ url: imgUrl, reason: 'Invalid image URL.' });
        continue;
      }
      if (parsedImgUrl.protocol !== 'http:' && parsedImgUrl.protocol !== 'https:') {
        failed.push({ url: imgUrl, reason: 'Unsupported image URL scheme.' });
        continue;
      }

      const headers: Record<string, string> = {
        accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1',
      };
      // Strictly attach source bearer token ONLY when exact origin matches sourceInitialOrigin.
      if (
        opts.bearerToken &&
        normalizedSourceOrigin !== null &&
        parsedImgUrl.origin === normalizedSourceOrigin
      ) {
        headers.authorization = `Bearer ${opts.bearerToken}`;
      }

      try {
        const res = await fetchImpl(imgUrl, {
          method: 'GET',
          headers,
          maxBytes,
          timeoutMs,
          ...(trustedOrigins ? { trustedOrigins } : {}),
          ...(opts.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });

        if (opts.signal?.aborted) {
          aborted = true;
          return;
        }

        if (res.status < 200 || res.status >= 300) {
          failed.push({ url: imgUrl, reason: `HTTP ${res.status}` });
          continue;
        }
        if (res.body.length === 0) {
          failed.push({ url: imgUrl, reason: 'Empty image response body.' });
          continue;
        }
        if (res.body.length > maxBytes) {
          failed.push({ url: imgUrl, reason: `Image exceeds ${maxBytes} byte cap.` });
          continue;
        }

        const detected = detectAllowedImageFormat(res.body, res.contentType);
        if (!detected) {
          failed.push({
            url: imgUrl,
            reason: `Rejected image MIME/magic bytes (content-type: "${res.contentType || 'unknown'}").`,
          });
          continue;
        }

        const sha256 = crypto.createHash('sha256').update(res.body).digest('hex');
        downloaded[idx] = {
          sourceUrl: imgUrl,
          bytes: res.body,
          sha256,
          mime: detected.mime,
          ext: detected.ext,
          defaultFileName: `${sha256.slice(0, 16)}.${detected.ext}`,
        };
      } catch (err) {
        if (
          opts.signal?.aborted ||
          (err instanceof SafeFetchError && err.code === 'aborted') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          aborted = true;
          return;
        }
        const msg =
          err instanceof SafeFetchError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : 'Image download failed';
        failed.push({ url: imgUrl, reason: msg });
      }
    }
  };

  const workerCount = Math.min(concurrency, toFetch.length);
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  if (aborted || opts.signal?.aborted) {
    throw new SafeFetchError('aborted', 'Image download aborted.');
  }

  const succeeded = downloaded.filter((d): d is DownloadedImportImage => d !== null);
  return {
    downloaded: succeeded,
    failed,
    missingImages: failed.length,
  };
}

function ensureContainedImportDir(vaultRealRoot: string, relDir: string): string {
  const safeRel = validateSafeRelativeDir(relDir, 'import media directory');
  const segments = safeRel.split('/');
  let current = vaultRealRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const nextPath = path.join(current, seg);
    const relSoFar = segments.slice(0, i + 1).join('/');
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(nextPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        throw new ImportMediaError(
          `Refusing to traverse symbolic link directory "${relSoFar}".`,
          'forbidden',
          403,
        );
      }
      if (!stat.isDirectory()) {
        throw new ImportMediaError(
          `Expected directory at "${relSoFar}", found a file.`,
          'conflict',
          409,
        );
      }
    } else {
      fs.mkdirSync(nextPath, { mode: 0o755 });
    }
    const realNext = fs.realpathSync(nextPath);
    if (!isContained(vaultRealRoot, realNext)) {
      throw new ImportMediaError(
        `Directory "${relSoFar}" resolves outside the vault root.`,
        'forbidden',
        403,
      );
    }
    current = realNext;
  }
  return current;
}

function readExistingRegularFileSha256(
  vaultRealRoot: string,
  absPath: string,
): string | null {
  let fd: number | null = null;
  try {
    fd = openNoFollow(absPath, fs.constants.O_RDONLY);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const realTarget = fs.realpathSync(absPath);
    if (!isContained(vaultRealRoot, realTarget)) return null;
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
      offset += n;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export interface LandImportImageParams {
  vaultId: string;
  vaultRealRoot: string;
  landingDir: string;
  image: DownloadedImportImage;
  docWorkspaces: DocWorkspaceService;
}

export interface LandedImportImage {
  relPath: string;
  absPath: string;
  sha256: string;
  bytes: number;
  created: boolean;
  reused: boolean;
}

/**
 * Phase B (LOCKED / disk): atomically lands a downloaded image into
 * `<landingDir>/<sha256[:16]>.<ext>` using `openNoFollow` (`O_CREAT | O_EXCL`),
 * `fs.realpath` containment, and `DocWorkspaceService.withFileMutationLock`.
 * When an existing regular file at the target path has an identical full SHA-256,
 * reuses it without duplicating bytes.
 */
export async function landImportImageToVault(
  params: LandImportImageParams,
): Promise<LandedImportImage> {
  const safeDir = validateSafeRelativeDir(params.landingDir, 'import media directory');
  params.docWorkspaces.assertNotIgnoredOrHiddenNotePath(params.vaultId, safeDir, { isDir: true });
  const targetDirReal = ensureContainedImportDir(params.vaultRealRoot, safeDir);

  const candidates = [
    `${params.image.sha256.slice(0, 16)}.${params.image.ext}`,
    `${params.image.sha256.slice(0, 32)}.${params.image.ext}`,
    `${params.image.sha256}.${params.image.ext}`,
  ];

  for (const fileName of candidates) {
    const relPath = `${safeDir}/${fileName}`;
    params.docWorkspaces.assertNotIgnoredOrHiddenNotePath(params.vaultId, relPath, {
      isDir: false,
    });
    const targetAbs = path.join(targetDirReal, fileName);

    const outcome = await params.docWorkspaces.withFileMutationLock(
      targetAbs,
      params.vaultId,
      async (): Promise<LandedImportImage | null> => {
        let fd: number | null = null;
        try {
          fd = openNoFollow(
            targetAbs,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o644,
          );
          fs.writeFileSync(fd, params.image.bytes);
          fs.fsyncSync(fd);
          fs.closeSync(fd);
          fd = null;
        } catch (err) {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
          }
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') {
            const existingSha = readExistingRegularFileSha256(params.vaultRealRoot, targetAbs);
            if (existingSha === params.image.sha256) {
              const existingReal = fs.realpathSync(targetAbs);
              return {
                relPath,
                absPath: existingReal,
                sha256: params.image.sha256,
                bytes: params.image.bytes.length,
                created: false,
                reused: true,
              };
            }
            // Different content at this short prefix -> fall through to longer hash filename.
            return null;
          }
          if (code === 'ELOOP') {
            throw new ImportMediaError(
              `Refusing to write image through symbolic link at "${relPath}".`,
              'forbidden',
              403,
            );
          }
          throw err;
        }

        const writtenReal = fs.realpathSync(targetAbs);
        if (!isContained(params.vaultRealRoot, writtenReal)) {
          try {
            fs.rmSync(targetAbs, { force: true });
          } catch {
            // ignore
          }
          throw new ImportMediaError(
            `Landed image "${relPath}" resolved outside the vault root.`,
            'forbidden',
            403,
          );
        }

        await params.docWorkspaces.registerLandedFile(params.vaultId, relPath, writtenReal);
        return {
          relPath,
          absPath: writtenReal,
          sha256: params.image.sha256,
          bytes: params.image.bytes.length,
          created: true,
          reused: false,
        };
      },
    );

    if (outcome) {
      return outcome;
    }
  }

  throw new ImportMediaError(
    `Could not land content-addressed image in "${safeDir}" due to filename conflicts.`,
    'conflict',
    409,
  );
}
