import fs from 'node:fs';
import path from 'node:path';

export interface PathIdentityOptions {
  platform?: NodeJS.Platform;
  /** Override realpath lookup (defaults to `fs.realpathSync.native` on win32, `fs.realpathSync` on POSIX). */
  realpathSync?: (target: string) => string;
}

export function pathModuleFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeDisplayPath(resolved: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return resolved;
  let out = path.win32.resolve(resolved.replace(/\//g, '\\'));
  if (/^[a-z]:/.test(out)) {
    out = out[0]!.toUpperCase() + out.slice(1);
  }
  const root = path.win32.parse(out).root;
  while (out.length > root.length && out.endsWith('\\')) {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Case-folds an already-canonicalized display path for key / comparison use
 * on case-insensitive platforms (`win32` and APFS-default `darwin`), keeping
 * POSIX (`linux`) case-sensitive. On `win32`, drive letters stay upper-case
 * (`C:\...`) while the rest of the path is lowercased.
 */
export function foldPathKey(canonicalDisplay: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const folded = canonicalDisplay.toLowerCase();
    return /^[a-z]:/.test(folded) ? folded[0]!.toUpperCase() + folded.slice(1) : folded;
  }
  if (platform === 'darwin') {
    return canonicalDisplay.toLowerCase();
  }
  return canonicalDisplay;
}

/**
 * Resolves `target` to its canonical **display** path:
 * - Resolves symlinks / junctions via the deepest existing ancestor (`fs.realpathSync.native`
 *   on `win32` so on-disk casing is returned, `fs.realpathSync` on POSIX), falling
 *   back gracefully to `path.resolve` when no ancestor exists.
 * - On `win32`, normalizes slashes to `\`, upper-cases the drive letter, and
 *   strips trailing non-root separators while preserving on-disk segment case.
 * - On POSIX, preserves existing behavior.
 */
export function canonicalizePath(target: string, opts: PathIdentityOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const pathMod = pathModuleFor(platform);
  const realpathFn =
    opts.realpathSync ?? (platform === 'win32' ? fs.realpathSync.native : fs.realpathSync);
  const preNormalized = platform === 'win32' ? target.replace(/\//g, '\\') : target;
  const absolute = pathMod.resolve(preNormalized);

  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    let real: string;
    try {
      real = realpathFn(current);
    } catch {
      const parent = pathMod.dirname(current);
      if (parent === current) {
        return normalizeDisplayPath(absolute, platform);
      }
      tail.unshift(pathMod.basename(current));
      current = parent;
      continue;
    }
    const normalizedReal = platform === 'win32' ? real.replace(/\//g, '\\') : real;
    const joined = tail.length > 0 ? pathMod.join(normalizedReal, ...tail) : normalizedReal;
    return normalizeDisplayPath(joined, platform);
  }
}

/**
 * Canonical path identity suitable for Map/Set keys, SQL lookups, and
 * equality comparisons (PA-270, unified with PA-126 darwin handling).
 *
 * Uses `canonicalizePath` (including `realpathSync.native` on `win32`) and
 * case-folds on `win32` and `darwin`. Keep display paths separate via
 * `canonicalizePath` — never show a case-folded key to users.
 */
export function canonicalPathKey(target: string, opts: PathIdentityOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  return foldPathKey(canonicalizePath(target, opts), platform);
}

/**
 * Pure (zero-I/O) normalization for containment checks (`isContained`) whose
 * inputs have already been realpath-resolved by the caller.
 */
export function normalizePathForComparison(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return foldPathKey(normalizeDisplayPath(target, 'win32'), 'win32');
  }
  if (platform === 'darwin') {
    return target.toLowerCase();
  }
  return target;
}

/**
 * True when `target` is `root` itself or lives beneath it.
 *
 * Both arguments must already be canonicalized (symlinks resolved). Compares
 * with `path.relative` (never `startsWith`) so `/home/me/srcEVIL` is not inside
 * `/home/me/src`, and normalizes case/separators on `win32` and `darwin` (PA-126,
 * PA-270) while leaving UNC / `\\?\` mismatches failing closed.
 */
export function isContained(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = pathModuleFor(platform);
  const a = normalizePathForComparison(root, platform);
  const b = normalizePathForComparison(target, platform);
  if (a === b) return true;
  const rel = pathMod.relative(a, b);
  return rel.length > 0 && !rel.startsWith('..') && !pathMod.isAbsolute(rel);
}
