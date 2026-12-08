import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { SessionArtifact, SessionArtifactKind } from '@pocketagent/protocol';
import { isContained } from '../workspaces/index.js';

const MAX_ARTIFACT_DEPTH = 4;
const MAX_ARTIFACT_COUNT = 200;
const MAX_METADATA_BYTES = 64 * 1024;

const ARTIFACT_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown']);
const TEXT_EXTS = new Set([
  '.txt',
  '.log',
  '.json',
  '.csv',
  '.xml',
  '.yaml',
  '.yml',
  '.css',
  '.js',
  '.mjs',
  '.ts',
  '.py',
  '.sh',
  '.html',
  '.htm',
]);

export function classifySessionArtifactKind(filename: string): SessionArtifactKind {
  const ext = path.extname(filename).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'other';
}

export function mimeTypeForSessionArtifact(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return ARTIFACT_MIME[ext] ?? 'application/octet-stream';
}

interface ArtifactSidecarMetadata {
  summary?: string | null;
  userFacing?: boolean;
}

async function readSidecarMetadata(filePath: string): Promise<ArtifactSidecarMetadata | null> {
  const metaPath = `${filePath}.metadata.json`;
  try {
    const stat = await fsPromises.stat(metaPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_METADATA_BYTES) return null;
    const raw = JSON.parse(await fsPromises.readFile(metaPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const summary = typeof obj.summary === 'string' && obj.summary.trim() ? obj.summary.trim() : null;
    const userFacing = typeof obj.userFacing === 'boolean' ? obj.userFacing : undefined;
    return {
      ...(summary !== null ? { summary } : {}),
      ...(userFacing !== undefined ? { userFacing } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * List user-relevant artifacts inside an agent's dedicated artifact directory
 * (e.g. `agy`'s `~/.gemini/antigravity-cli/brain/<conversationId>`).
 *
 * Skips dot-prefixed entries (`.system_generated/`, `.user_uploaded/`) and
 * `*.metadata.json` sidecar files (reading sidecars to enrich their sibling
 * artifact with `summary` and `userFacing`). Never creates directories on read.
 */
export async function listSessionArtifacts(artifactDir: string): Promise<SessionArtifact[]> {
  let realRoot: string;
  try {
    realRoot = await fsPromises.realpath(artifactDir);
  } catch {
    return [];
  }

  const results: SessionArtifact[] = [];

  async function walk(currentDir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_ARTIFACT_DEPTH || results.length >= MAX_ARTIFACT_COUNT) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= MAX_ARTIFACT_COUNT) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.name.endsWith('.metadata.json')) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      // Never follow symlinks that leave the artifact directory.
      let realEntry: string;
      try {
        realEntry = await fsPromises.realpath(fullPath);
      } catch {
        continue;
      }
      if (!isContained(realRoot, realEntry) || realEntry === realRoot) continue;

      if (entry.isDirectory()) {
        await walk(fullPath, relName, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fsPromises.stat(realEntry);
          if (!stat.isFile()) continue;
          const meta = await readSidecarMetadata(fullPath);
          const scratch = relName === 'scratch' || relName.startsWith('scratch/');
          results.push({
            name: relName,
            size: stat.size,
            modifiedAt: Math.floor(stat.mtimeMs),
            kind: classifySessionArtifactKind(relName),
            ...(meta?.summary ? { summary: meta.summary } : {}),
            ...(meta?.userFacing !== undefined ? { userFacing: meta.userFacing } : {}),
            ...(scratch ? { scratch: true } : {}),
          });
        } catch {
          // Skip files that disappeared mid-walk.
        }
      }
    }
  }

  await walk(realRoot, '', 0);

  // Primary (non-scratch) artifacts first, then `userFacing`, then newest first.
  results.sort((a, b) => {
    const scratchDiff = Number(Boolean(a.scratch)) - Number(Boolean(b.scratch));
    if (scratchDiff !== 0) return scratchDiff;
    const facingDiff = Number(Boolean(b.userFacing)) - Number(Boolean(a.userFacing));
    if (facingDiff !== 0) return facingDiff;
    return b.modifiedAt - a.modifiedAt;
  });

  return results;
}

export type ResolvedSessionArtifactFile =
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

/**
 * Resolve and authorize a single artifact file inside an agent's dedicated
 * artifact directory using `fs.realpath` + `isContained`. Dot-prefixed path
 * segments (such as `.system_generated` and `.user_uploaded`) are always
 * refused so internal agent logs cannot be read via this route.
 */
export async function resolveSessionArtifactFile(
  artifactDir: string,
  requestedName: string,
): Promise<ResolvedSessionArtifactFile> {
  const trimmed = requestedName.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, status: 400, code: 'bad_request', message: 'Invalid artifact name.' };
  }

  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Invalid or forbidden artifact path.' };
  }

  let realRoot: string;
  try {
    realRoot = await fsPromises.realpath(artifactDir);
  } catch {
    return { ok: false, status: 404, code: 'not_found', message: 'Artifact not found.' };
  }

  const candidate = path.resolve(realRoot, trimmed);
  if (!isContained(realRoot, candidate) || candidate === realRoot) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Invalid or forbidden artifact path.' };
  }

  let realTarget: string;
  try {
    realTarget = await fsPromises.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: false, status: 404, code: 'not_found', message: 'Artifact not found.' };
    }
    return { ok: false, status: 403, code: 'forbidden', message: 'Invalid or forbidden artifact path.' };
  }

  if (!isContained(realRoot, realTarget) || realTarget === realRoot) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Invalid or forbidden artifact path.' };
  }

  // Re-check resolved relative segments so a symlink inside the dir cannot
  // point into `.system_generated/` either.
  const resolvedRel = path.relative(realRoot, realTarget);
  if (resolvedRel.split(path.sep).some((seg) => seg.startsWith('.'))) {
    return { ok: false, status: 403, code: 'forbidden', message: 'Invalid or forbidden artifact path.' };
  }

  let stat: fs.Stats;
  try {
    stat = await fsPromises.stat(realTarget);
  } catch {
    return { ok: false, status: 404, code: 'not_found', message: 'Artifact not found.' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, code: 'bad_request', message: 'Requested artifact is not a file.' };
  }

  return {
    ok: true,
    filePath: realTarget,
    mimeType: mimeTypeForSessionArtifact(realTarget),
    size: stat.size,
  };
}
