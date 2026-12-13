import { z } from 'zod';

/**
 * PA-203 (Notes v2 Foundation): Two-version format compatibility helpers.
 *
 * Every PocketAgent-defined Notes v2 format carries two `"major.minor"` version
 * stamps:
 * - `v`: the format version the file or block was last written with.
 * - `min`: the oldest reader version that can still render it correctly.
 *
 * Comparing numerically (`"1.10"` > `"1.9"`):
 * - `supported >= v` (and `>= min`) -> `'full'`
 * - `min <= supported < v` -> `'notice'` (render with newer-version notice; splice edits allowed)
 * - `supported < min` -> `'refuse'` (show upgrade card + raw source; read-only)
 *
 * Borrowed Obsidian plugin formats (Kanban, Tasks, Iconize, Excalidraw, JSON
 * Canvas, Day Planner) intentionally carry no PocketAgent stamp.
 */

export const FORMAT_VERSION_RE = /^\d+\.\d+$/;

export const FormatVersion = z
  .string()
  .regex(FORMAT_VERSION_RE, 'Format version must be a "major.minor" numeric string (e.g. "1.0").');
export type FormatVersion = z.infer<typeof FormatVersion>;

export const ReaderTier = z.enum(['full', 'notice', 'refuse']);
export type ReaderTier = z.infer<typeof ReaderTier>;

export const KnownFormatId = z.enum(['vault-config', 'pa-dashboard', 'pa-widget', 'pa-ink-notebook']);
export type KnownFormatId = z.infer<typeof KnownFormatId>;

export interface ParsedFormatVersion {
  major: number;
  minor: number;
}

export interface FormatStamp {
  v: string;
  min: string;
}

export interface FormatReleaseEntry {
  formatId: string;
  version: string;
  appRelease: string;
  summary?: string;
}

/**
 * Format versions supported by this build of PocketAgent.
 * Future stories bump the relevant entry when they add format capabilities.
 */
export const SUPPORTED_FORMAT_VERSIONS: Readonly<Record<KnownFormatId, string>> = {
  'vault-config': '1.0',
  'pa-dashboard': '1.0',
  'pa-widget': '1.0',
  'pa-ink-notebook': '1.0',
};

/**
 * Authoritative release table mapping each PocketAgent-defined format version
 * to the PocketAgent app release that introduced it. Used by
 * `NeedsNewerVersionCard` and `/config` refuse responses.
 */
export const FORMAT_RELEASES: readonly FormatReleaseEntry[] = [
  {
    formatId: 'vault-config',
    version: '1.0',
    appRelease: '0.1.0',
    summary: 'Initial .pocketagent-notes/vault.json schema (folderIcons, dashboards).',
  },
  {
    formatId: 'pa-dashboard',
    version: '1.0',
    appRelease: '0.1.0',
    summary: 'Initial PocketAgent dashboard note frontmatter format.',
  },
  {
    formatId: 'pa-widget',
    version: '1.0',
    appRelease: '0.1.0',
    summary: 'Initial PocketAgent fenced widget block format.',
  },
  {
    formatId: 'pa-ink-notebook',
    version: '1.0',
    appRelease: '0.1.0',
    summary: 'Initial PDF-backed ink notebook frontmatter format.',
  },
];

/**
 * Parses a `"major.minor"` format version string into non-negative integers.
 * Returns `null` for malformed strings instead of throwing so unknown future
 * formats never crash older readers.
 */
export function parseFormatVersion(raw: unknown): ParsedFormatVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!FORMAT_VERSION_RE.test(trimmed)) return null;
  const dot = trimmed.indexOf('.');
  const major = Number(trimmed.slice(0, dot));
  const minor = Number(trimmed.slice(dot + 1));
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || major < 0 || minor < 0) {
    return null;
  }
  return { major, minor };
}

export function isValidFormatVersion(raw: unknown): raw is string {
  return parseFormatVersion(raw) !== null;
}

/**
 * Numerically compares two `"major.minor"` strings (`"1.10"` > `"1.9"`).
 * Throws if either operand is not a valid `"major.minor"` string.
 */
export function compareFormatVersions(a: string, b: string): number {
  const pa = parseFormatVersion(a);
  const pb = parseFormatVersion(b);
  if (!pa) throw new Error(`Invalid format version: ${JSON.stringify(a)}`);
  if (!pb) throw new Error(`Invalid format version: ${JSON.stringify(b)}`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  return 0;
}

/** Returns the greater of two valid `"major.minor"` version strings. */
export function maxFormatVersion(a: string, b: string): string {
  return compareFormatVersions(a, b) >= 0 ? a.trim() : b.trim();
}

/**
 * Determines the reader compatibility tier for a reader supporting `supported`
 * when opening content stamped with written version `v` and minimum reader `min`.
 *
 * - `refuse`: `supported < min` (or `min` cannot be parsed safely).
 * - `notice`: `min <= supported < v` (or `v` cannot be parsed safely while `min <= supported`).
 * - `full`: `supported >= v` and `supported >= min`.
 */
export function readerTier(
  supported: string,
  v: string | null | undefined,
  min: string | null | undefined,
): ReaderTier {
  const s = parseFormatVersion(supported);
  if (!s) {
    throw new Error(`Invalid supported format version: ${JSON.stringify(supported)}`);
  }

  const hasV = v !== null && v !== undefined && String(v).trim() !== '';
  const hasMin = min !== null && min !== undefined && String(min).trim() !== '';

  if (!hasV && !hasMin) {
    return 'full';
  }

  // When a writer stamped `v` without `min`, conservatively assume `min = v`
  // so an older reader does not misrender an unfamiliar major/minor revision.
  const effectiveMinRaw = hasMin ? min : v;
  const mv = parseFormatVersion(effectiveMinRaw);
  if (!mv) {
    return 'refuse';
  }
  if (s.major < mv.major || (s.major === mv.major && s.minor < mv.minor)) {
    return 'refuse';
  }

  if (!hasV) {
    return 'full';
  }
  const wv = parseFormatVersion(v);
  if (!wv) {
    return 'notice';
  }
  if (s.major < wv.major || (s.major === wv.major && s.minor < wv.minor)) {
    return 'notice';
  }
  return 'full';
}

export interface StampOnWriteOptions {
  /** Existing `v` stamp from the file before this edit, if any. */
  existingV?: string | null;
  /** Existing `min` stamp from the file before this edit, if any. */
  existingMin?: string | null;
  /** Current writer's format version (e.g. `'1.0'`). */
  writerVersion: string;
  /**
   * Minimum reader version required by the features actually written in this
   * operation (defaults to `'1.0'`). Writers only raise `min` when using a
   * feature older readers cannot render.
   */
  requiredMin?: string;
}

/**
 * Computes the next `{ v, min }` format stamps for a write.
 *
 * Invariants:
 * - Never lowers `v` below `existingV`.
 * - Never lowers `min` below `existingMin`.
 * - Raises `min` only when `requiredMin` exceeds `existingMin`.
 * - Guarantees `v >= min`.
 */
export function stampOnWrite(opts: StampOnWriteOptions): FormatStamp {
  const writerV = opts.writerVersion.trim();
  const reqMin = (opts.requiredMin ?? '1.0').trim();
  if (!isValidFormatVersion(writerV)) {
    throw new Error(`Invalid writerVersion: ${JSON.stringify(opts.writerVersion)}`);
  }
  if (!isValidFormatVersion(reqMin)) {
    throw new Error(`Invalid requiredMin: ${JSON.stringify(opts.requiredMin)}`);
  }

  const existingMinValid = isValidFormatVersion(opts.existingMin) ? opts.existingMin.trim() : null;
  const existingVValid = isValidFormatVersion(opts.existingV) ? opts.existingV.trim() : null;

  const nextMin = existingMinValid ? maxFormatVersion(existingMinValid, reqMin) : reqMin;
  let nextV = existingVValid ? maxFormatVersion(existingVValid, writerV) : writerV;
  nextV = maxFormatVersion(nextV, nextMin);

  return { v: nextV, min: nextMin };
}

/**
 * Looks up the PocketAgent release entry that introduced `(formatId, version)`.
 */
export function lookupFormatRelease(
  formatId: string,
  version: string,
  releases: readonly FormatReleaseEntry[] = FORMAT_RELEASES,
): FormatReleaseEntry | null {
  const normalizedTarget = version.trim();
  for (const entry of releases) {
    if (entry.formatId === formatId && entry.version === normalizedTarget) {
      return entry;
    }
  }
  return null;
}

/**
 * Formats a concise human-readable upgrade requirement phrase, e.g.
 * `"format 1.5, release 0.4.0"` when known in `FORMAT_RELEASES` or
 * `"format 2.0 (a newer release)"` when the version postdates this build's table.
 */
export function describeRequiredFormatRelease(
  formatId: string,
  requiredVersion: string,
  releases: readonly FormatReleaseEntry[] = FORMAT_RELEASES,
): { formatVersion: string; appRelease: string | null; text: string } {
  const cleaned = requiredVersion.trim() || 'unknown';
  const found = lookupFormatRelease(formatId, cleaned, releases);
  if (found) {
    return {
      formatVersion: cleaned,
      appRelease: found.appRelease,
      text: `format ${cleaned}, release ${found.appRelease}`,
    };
  }
  return {
    formatVersion: cleaned,
    appRelease: null,
    text: `format ${cleaned}`,
  };
}

function unquoteStampScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts raw string stamps (`<prefix>` and `<prefix>-min`) directly from raw
 * YAML frontmatter text so unquoted values like `1.10` or `1.0` never lose
 * trailing zeros through JavaScript `Number` coercion.
 */
export function extractFrontmatterFormatStamp(
  rawFrontmatter: string | null | undefined,
  keyPrefix: string,
): { v: string | null; min: string | null } | null {
  if (!rawFrontmatter || !keyPrefix.trim()) return null;
  const vRe = new RegExp(`^[ \\t]*${escapeRegExp(keyPrefix)}[ \\t]*:[ \\t]*([^\\r\\n#]*?)[ \\t]*(?:#.*)?$`, 'm');
  const minRe = new RegExp(`^[ \\t]*${escapeRegExp(keyPrefix)}-min[ \\t]*:[ \\t]*([^\\r\\n#]*?)[ \\t]*(?:#.*)?$`, 'm');
  const vMatch = vRe.exec(rawFrontmatter);
  const minMatch = minRe.exec(rawFrontmatter);
  const v = vMatch?.[1] !== undefined ? unquoteStampScalar(vMatch[1]) || null : null;
  const min = minMatch?.[1] !== undefined ? unquoteStampScalar(minMatch[1]) || null : null;
  if (v === null && min === null) return null;
  return { v, min };
}

/**
 * Extracts optional `v` and `min` stamps from a fenced widget block body.
 * Supports both JSON objects (`{"v": "1.2", "min": "1.0"}`) and YAML/key-value
 * lines (`v: 1.2\nmin: 1.0`) without crashing on malformed block content.
 */
export function extractWidgetFormatStamp(
  blockContent: string,
): { v: string | null; min: string | null } | null {
  const trimmed = blockContent.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawV = obj.v ?? obj.formatVersion;
        const rawMin = obj.min ?? obj.minReaderVersion;
        const v = typeof rawV === 'string' ? rawV.trim() : null;
        const min = typeof rawMin === 'string' ? rawMin.trim() : null;
        if (v !== null || min !== null) {
          return { v: v || null, min: min || null };
        }
      }
    } catch {
      // Fall through to line-based extraction for partial/YAML-like syntax.
    }
  }

  let v: string | null = null;
  let min: string | null = null;
  for (const line of trimmed.split(/\r?\n/)) {
    const m = /^[ \t]*(v|min|formatVersion|minReaderVersion)[ \t]*:[ \t]*([^\r\n#]*?)[ \t]*(?:#.*)?$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const val = unquoteStampScalar(m[2] ?? '');
    if (!val) continue;
    if ((key === 'v' || key === 'formatVersion') && v === null) {
      v = val;
    } else if ((key === 'min' || key === 'minReaderVersion') && min === null) {
      min = val;
    }
  }
  if (v === null && min === null) return null;
  return { v, min };
}

/**
 * Extracts optional per-section version stamps (`formatVersion`/`minReaderVersion`
 * or `v`/`min`) from an object section inside `vault.json`.
 */
export function extractSectionFormatStamp(
  sectionValue: unknown,
): { v: string | null; min: string | null } | null {
  if (!sectionValue || typeof sectionValue !== 'object' || Array.isArray(sectionValue)) {
    return null;
  }
  const obj = sectionValue as Record<string, unknown>;
  const rawV = obj.formatVersion ?? obj.v;
  const rawMin = obj.minReaderVersion ?? obj.min;
  const v = typeof rawV === 'string' && rawV.trim() ? rawV.trim() : null;
  const min = typeof rawMin === 'string' && rawMin.trim() ? rawMin.trim() : null;
  if (v === null && min === null) return null;
  return { v, min };
}
