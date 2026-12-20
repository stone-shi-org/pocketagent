import { z } from 'zod';
import { FormatVersion, ReaderTier, SUPPORTED_FORMAT_VERSIONS } from './format-version.js';

/**
 * PA-203 (Notes v2 Foundation): `.pocketagent-notes/vault.json` schemas,
 * canonical sorted-key serializer, and byte-preserving JSON splicer.
 *
 * Design invariants:
 * - Stored in `<vault>/.pocketagent-notes/vault.json` and committed to git.
 * - Hidden from the vault tree, search, link/task indexes, and agent file tools
 *   via the existing `.pocketagent*` protected prefix.
 * - Serialized with sorted keys, 2-space indent, one entry per line, and a
 *   trailing newline so concurrent edits from two hosts merge line by line in git.
 * - Unknown keys survive PATCHes byte-for-byte outside the changed key.
 */

export const VAULT_CONFIG_DIR = '.pocketagent-notes';
export const VAULT_CONFIG_FILE = 'vault.json';
export const VAULT_CONFIG_REL_PATH = `${VAULT_CONFIG_DIR}/${VAULT_CONFIG_FILE}`;
export const VAULT_CONFIG_FORMAT_ID = 'vault-config' as const;
export const VAULT_CONFIG_SUPPORTED_VERSION = SUPPORTED_FORMAT_VERSIONS['vault-config'];
export const MAX_VAULT_CONFIG_BYTES = 512 * 1024;

export const VaultFolderIconObject = z.object({
  icon: z.string().trim().min(1).max(200),
  color: z.string().trim().min(1).max(64).optional(),
});
export type VaultFolderIconObject = z.infer<typeof VaultFolderIconObject>;

/**
 * PA-205: `folderIcons` entries are stored canonically as `{ "icon": "...", "color": "..." }`
 * (with `color` omitted when default). Legacy string values written by PA-203 remain accepted
 * for backwards compatibility.
 */
export const VaultFolderIconValue = z.union([
  z.string().trim().min(1).max(200),
  VaultFolderIconObject,
]);
export type VaultFolderIconValue = z.infer<typeof VaultFolderIconValue>;

export const VaultFolderIcons = z.record(z.string().min(1).max(1024), VaultFolderIconValue);
export type VaultFolderIcons = z.infer<typeof VaultFolderIcons>;

export function normalizeVaultFolderIconValue(
  value: VaultFolderIconValue | undefined,
): { icon: string; color: string | null } | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? { icon: trimmed, color: null } : null;
  }
  const icon = value.icon.trim();
  if (!icon) return null;
  const color = typeof value.color === 'string' && value.color.trim().length > 0 ? value.color.trim() : null;
  return { icon, color };
}

/**
 * PA-211 (Notes v2 9): Pinned dashboard entry stored under `dashboards.pinned`
 * in `.pocketagent-notes/vault.json`.
 */
export const VaultPinnedDashboard = z.object({
  path: z.string().trim().min(1).max(1024),
  icon: z.string().trim().min(1).max(200).optional(),
  color: z.string().trim().min(1).max(64).optional(),
});
export type VaultPinnedDashboard = z.infer<typeof VaultPinnedDashboard>;

export interface NormalizedVaultDashboardsConfig {
  pinned: VaultPinnedDashboard[];
  /** When true and `pinned.length > 0`, opening the vault lands on `pinned[0].path`. */
  landingPage: boolean;
}

export const VaultDashboardsConfig = z.union([
  z.record(z.string().min(1).max(200), z.unknown()),
  z.array(VaultPinnedDashboard),
]);
export type VaultDashboardsConfig = z.infer<typeof VaultDashboardsConfig>;

function normalizePinnedDashboardArray(raw: unknown): VaultPinnedDashboard[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: VaultPinnedDashboard[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawPath = typeof obj.path === 'string' ? obj.path.trim().replace(/\\/g, '/').replace(/^\/+/, '') : '';
    if (!rawPath || rawPath.length > 1024 || seen.has(rawPath)) continue;
    seen.add(rawPath);
    const icon = typeof obj.icon === 'string' && obj.icon.trim().length > 0 && obj.icon.length <= 200
      ? obj.icon.trim()
      : undefined;
    const color = typeof obj.color === 'string' && obj.color.trim().length > 0 && obj.color.length <= 64
      ? obj.color.trim()
      : undefined;
    out.push({
      path: rawPath,
      ...(icon ? { icon } : {}),
      ...(color ? { color } : {}),
    });
  }
  return out;
}

/**
 * Normalizes `vault.json`'s `dashboards` section into `{ pinned, landingPage }`.
 * Accepts both the canonical object shape (`{ pinned: [...], landingPage?: boolean }`)
 * and a hand-authored bare array (`[{ path, icon }]`) for git interoperability.
 */
export function normalizeVaultDashboardsConfig(
  raw: VaultDashboardsConfig | unknown,
): NormalizedVaultDashboardsConfig {
  if (Array.isArray(raw)) {
    return {
      pinned: normalizePinnedDashboardArray(raw),
      landingPage: false,
    };
  }
  if (!raw || typeof raw !== 'object') {
    return { pinned: [], landingPage: false };
  }
  const obj = raw as Record<string, unknown>;
  const pinned = normalizePinnedDashboardArray(obj.pinned ?? obj.items);
  const landingPage = obj.landingPage === true;
  return { pinned, landingPage };
}

/**
 * PA-206 (Notes v2 4): Per-vault Quick Task preferences stored under `quickTask`
 * in `.pocketagent-notes/vault.json`.
 */
export const VaultQuickTaskDestination = z.enum(['board', 'daily']);
export type VaultQuickTaskDestination = z.infer<typeof VaultQuickTaskDestination>;

export const VaultQuickTaskConfig = z
  .object({
    destination: VaultQuickTaskDestination.optional(),
    boardPath: z.string().trim().min(1).max(1024).optional(),
    boardLane: z.string().trim().min(1).max(200).optional(),
    dailyHeading: z.string().trim().min(1).max(200).optional(),
  })
  .passthrough();
export type VaultQuickTaskConfig = z.infer<typeof VaultQuickTaskConfig>;

/**
 * PA-207 (Notes v2 5): Optional per-vault Calendar preferences stored under
 * `calendar` in `.pocketagent-notes/vault.json`. Monthly and yearly notes are
 * off by default; daily, weekly, and Day Planner configs are read strictly
 * read-only from `.obsidian/`.
 */
export const CalendarTaskDragDateField = z.enum(['due', 'scheduled']);
export type CalendarTaskDragDateField = z.infer<typeof CalendarTaskDragDateField>;

export const DayPlannerEventFormat = z.enum(['task', 'bullet']);
export type DayPlannerEventFormat = z.infer<typeof DayPlannerEventFormat>;

export const VaultPeriodicNoteConfig = z
  .object({
    enabled: z.boolean().optional(),
    format: z.string().trim().min(1).max(120).optional(),
    folder: z.string().trim().max(512).optional(),
    template: z.string().trim().max(512).optional(),
  })
  .passthrough();
export type VaultPeriodicNoteConfig = z.infer<typeof VaultPeriodicNoteConfig>;

export const VaultCalendarConfig = z
  .object({
    monthlyNote: VaultPeriodicNoteConfig.optional(),
    yearlyNote: VaultPeriodicNoteConfig.optional(),
    taskDragDateField: CalendarTaskDragDateField.optional(),
    /** Optional vault-level override for new Day Planner blocks (`'bullet'` = plain calendar event, `'task'` = `- [ ]`). */
    dayPlannerEventFormat: DayPlannerEventFormat.optional(),
  })
  .passthrough();
export type VaultCalendarConfig = z.infer<typeof VaultCalendarConfig>;

export const VaultHolidaysConfig = z
  .object({
    regions: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    includeObservances: z.boolean().optional(),
  })
  .passthrough();
export type VaultHolidaysConfig = z.infer<typeof VaultHolidaysConfig>;

export const VaultConfigData = z
  .object({
    formatVersion: z.string(),
    minReaderVersion: z.string(),
    folderIcons: VaultFolderIcons,
    dashboards: VaultDashboardsConfig,
    quickTask: VaultQuickTaskConfig.optional(),
    calendar: VaultCalendarConfig.optional(),
    holidays: VaultHolidaysConfig.optional(),
  })
  .passthrough();
export type VaultConfigData = z.infer<typeof VaultConfigData>;

export const DEFAULT_VAULT_CONFIG_DATA: VaultConfigData = {
  formatVersion: VAULT_CONFIG_SUPPORTED_VERSION,
  minReaderVersion: '1.0',
  folderIcons: {},
  dashboards: {},
};

export const VaultConfigResponse = z.object({
  vaultId: z.string(),
  exists: z.boolean(),
  /** Current SHA-256 of raw file bytes on disk, or `null` when absent/unreadable. */
  version: z.string().nullable(),
  /** Root compatibility tier (`null` when malformed/unreadable). */
  tier: ReaderTier.nullable(),
  /** Per-section compatibility tiers for any section carrying its own version stamp. */
  sectionTiers: z.record(z.string(), ReaderTier),
  /** True when the file cannot be parsed, is not an object, is a symlink, or exceeds size cap. */
  malformed: z.boolean(),
  /** Human-readable diagnostic when `malformed` is true. */
  error: z.string().nullable(),
  /** True when the entire config file must not be written (malformed or root `tier === 'refuse'`). */
  readOnly: z.boolean(),
  /** Individual section names that are read-only due to `tier === 'refuse'`. */
  readOnlySections: z.array(z.string()),
  /** Required minimum format version when root `tier === 'refuse'`. */
  requiredFormatVersion: z.string().nullable(),
  /** App release introducing `requiredFormatVersion`, when known in `FORMAT_RELEASES`. */
  requiredRelease: z.string().nullable(),
  /** Parsed config (with defaults filled in for missing initial sections). */
  config: VaultConfigData,
  /** Bounded raw file text returned when `malformed` or `tier === 'refuse'` so the UI can show it. */
  raw: z.string().nullable(),
  /** True when a PATCH resulted in identical bytes and skipped writing. */
  unchanged: z.boolean().optional(),
});
export type VaultConfigResponse = z.infer<typeof VaultConfigResponse>;

/**
 * Keyed patch request for `PATCH /api/notes/vaults/:id/config`.
 *
 * Each top-level key in `patch` names a section (e.g. `folderIcons`,
 * `dashboards`, or a future story's section). Its value is a keyed map of entry
 * updates where `null` deletes that key and any non-null value sets/replaces it.
 * Keys omitted from `patch` are never modified.
 */
export const PatchVaultConfigRequest = z.object({
  /** SHA-256 from the last GET/PATCH, or `null` only when creating a missing vault.json. */
  baseVersion: z.string().trim().min(8).max(128).nullable(),
  patch: z.record(
    z.string().min(1).max(120),
    z.record(z.string().min(1).max(1024), z.unknown().nullable()),
  ),
  /**
   * Optional minimum reader version required by features written in this patch.
   * `stampOnWrite` raises `minReaderVersion` only when this exceeds the existing stamp.
   */
  requiredMinReaderVersion: FormatVersion.optional(),
});
export type PatchVaultConfigRequest = z.infer<typeof PatchVaultConfigRequest>;

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isUnsafeConfigKey(key: string): boolean {
  return FORBIDDEN_JSON_KEYS.has(key);
}

/** Deterministic code-unit string comparison matching standard git/JSON sorting. */
export function compareJsonKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Serializes any JSON-compatible value with sorted object keys, 2-space
 * indentation, and one entry per line for non-empty objects and arrays.
 */
export function serializeJsonValueCanonical(value: unknown, indentLevel = 0): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  const pad = '  '.repeat(indentLevel);
  const childPad = '  '.repeat(indentLevel + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => {
      const serialized = item === undefined ? 'null' : serializeJsonValueCanonical(item, indentLevel + 1);
      return `${childPad}${serialized}`;
    });
    return `[\n${items.join(',\n')}\n${pad}]`;
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined && !FORBIDDEN_JSON_KEYS.has(k))
    .sort(compareJsonKeys);
  if (keys.length === 0) return '{}';

  const lines = keys.map(
    (k) => `${childPad}${JSON.stringify(k)}: ${serializeJsonValueCanonical(obj[k], indentLevel + 1)}`,
  );
  return `{\n${lines.join(',\n')}\n${pad}}`;
}

/**
 * Serializes a complete `vault.json` object with sorted keys, 2-space indent,
 * one entry per line, and a trailing newline.
 */
export function serializeVaultConfigCanonical(obj: Record<string, unknown>): string {
  return `${serializeJsonValueCanonical(obj, 0)}\n`;
}

export interface ScannedJsonMember {
  key: string;
  rawKey: string;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
  rawValue: string;
}

function skipWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function scanJsonStringEnd(src: string, start: number): number {
  if (src.charCodeAt(start) !== 34 /* " */) return -1;
  let i = start + 1;
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 34 /* " */) {
      return i + 1;
    }
    i++;
  }
  return -1;
}

function scanJsonValueEnd(src: string, start: number): number {
  const i = skipWs(src, start);
  if (i >= src.length) return -1;
  const ch = src.charCodeAt(i);
  if (ch === 34 /* " */) {
    return scanJsonStringEnd(src, i);
  }
  if (ch === 123 /* { */ || ch === 91 /* [ */) {
    let depth = 0;
    let pos = i;
    while (pos < src.length) {
      const c = src.charCodeAt(pos);
      if (c === 34 /* " */) {
        const end = scanJsonStringEnd(src, pos);
        if (end < 0) return -1;
        pos = end;
        continue;
      }
      if (c === 123 || c === 91) {
        depth++;
      } else if (c === 125 || c === 93) {
        depth--;
        if (depth === 0) return pos + 1;
      }
      pos++;
    }
    return -1;
  }
  // Primitive (number, true, false, null)
  let pos = i;
  while (pos < src.length) {
    const c = src.charCodeAt(pos);
    if (
      c === 44 /* , */ ||
      c === 125 /* } */ ||
      c === 93 /* ] */ ||
      c === 32 ||
      c === 9 ||
      c === 10 ||
      c === 13
    ) {
      break;
    }
    pos++;
  }
  return pos > i ? pos : -1;
}

/**
 * Scans the direct members of a valid JSON object string, capturing exact
 * byte/char offsets and raw slices so untouched members survive edits byte-for-byte.
 * Returns `null` if `src` is not a well-formed JSON object.
 */
export function scanJsonObjectMembers(src: string): ScannedJsonMember[] | null {
  let i = skipWs(src, 0);
  if (i >= src.length || src.charCodeAt(i) !== 123 /* { */) return null;
  i = skipWs(src, i + 1);
  const members: ScannedJsonMember[] = [];
  if (i < src.length && src.charCodeAt(i) === 125 /* } */) {
    return members;
  }

  while (i < src.length) {
    i = skipWs(src, i);
    const keyStart = i;
    const keyEnd = scanJsonStringEnd(src, keyStart);
    if (keyEnd < 0) return null;
    const rawKey = src.slice(keyStart, keyEnd);
    let key: string;
    try {
      const decoded: unknown = JSON.parse(rawKey);
      if (typeof decoded !== 'string') return null;
      key = decoded;
    } catch {
      return null;
    }
    i = skipWs(src, keyEnd);
    if (i >= src.length || src.charCodeAt(i) !== 58 /* : */) return null;
    const valueStart = skipWs(src, i + 1);
    const valueEnd = scanJsonValueEnd(src, valueStart);
    if (valueEnd < 0) return null;
    const rawValue = src.slice(valueStart, valueEnd);
    members.push({ key, rawKey, keyStart, keyEnd, valueStart, valueEnd, rawValue });
    i = skipWs(src, valueEnd);
    if (i >= src.length) return null;
    if (src.charCodeAt(i) === 44 /* , */) {
      i++;
      continue;
    }
    if (src.charCodeAt(i) === 125 /* } */) {
      return members;
    }
    return null;
  }
  return null;
}

/**
 * Re-indents a preserved raw JSON member slice if its surrounding indent changed,
 * otherwise returns it verbatim. For top-level `vault.json` members indented at
 * 2 spaces, this returns `rawValue` byte-for-byte unchanged.
 */
function buildPatchedJsonObject(
  rawText: string,
  changedEntries: ReadonlyMap<string, string>,
  deletedKeys: ReadonlySet<string>,
  indentLevel: number,
): string | null {
  const members = scanJsonObjectMembers(rawText);
  if (!members) return null;

  const memberByKey = new Map<string, ScannedJsonMember>();
  for (const m of members) {
    memberByKey.set(m.key, m);
  }

  // Fast byte-exact splice path: when every changed key already exists and no
  // keys are added or deleted, splice ONLY the `[valueStart, valueEnd]` ranges.
  // Every byte outside those exact value slices survives unchanged.
  let hasAddedOrDeleted = false;
  for (const key of changedEntries.keys()) {
    if (!memberByKey.has(key)) {
      hasAddedOrDeleted = true;
      break;
    }
  }
  if (!hasAddedOrDeleted) {
    for (const key of deletedKeys) {
      if (memberByKey.has(key)) {
        hasAddedOrDeleted = true;
        break;
      }
    }
  }

  if (!hasAddedOrDeleted) {
    const replacements: Array<{ start: number; end: number; text: string }> = [];
    for (const [key, serializedVal] of changedEntries) {
      const m = memberByKey.get(key)!;
      if (m.rawValue !== serializedVal) {
        replacements.push({ start: m.valueStart, end: m.valueEnd, text: serializedVal });
      }
    }
    if (replacements.length === 0) return rawText;
    replacements.sort((a, b) => b.start - a.start);
    let out = rawText;
    for (const r of replacements) {
      out = out.slice(0, r.start) + r.text + out.slice(r.end);
    }
    return out;
  }

  // Insert/delete path: preserve the exact `rawKey: rawValue` text of every
  // untouched member, update changed members, drop deleted members, and insert
  // new members in sorted key order so git merges stay line-by-line clean.
  const entries: Array<{ key: string; rawKey: string; rawValue: string }> = [];
  for (const m of members) {
    if (deletedKeys.has(m.key)) continue;
    const replacement = changedEntries.get(m.key);
    entries.push({
      key: m.key,
      rawKey: m.rawKey,
      rawValue: replacement !== undefined ? replacement : m.rawValue,
    });
  }

  const newKeys = [...changedEntries.keys()]
    .filter((k) => !memberByKey.has(k) && !deletedKeys.has(k))
    .sort(compareJsonKeys);

  for (const newKey of newKeys) {
    const newEntry = {
      key: newKey,
      rawKey: JSON.stringify(newKey),
      rawValue: changedEntries.get(newKey)!,
    };
    const insertAt = entries.findIndex((e) => compareJsonKeys(newKey, e.key) < 0);
    if (insertAt === -1) {
      entries.push(newEntry);
    } else {
      entries.splice(insertAt, 0, newEntry);
    }
  }

  const pad = '  '.repeat(indentLevel);
  const childPad = '  '.repeat(indentLevel + 1);
  if (entries.length === 0) return '{}';
  const lines = entries.map((e) => `${childPad}${e.rawKey}: ${e.rawValue}`);
  return `{\n${lines.join(',\n')}\n${pad}}`;
}

/**
 * Applies keyed section patches and version stamps onto existing `vault.json`
 * raw text (or creates canonical JSON when `rawText` is `null`).
 *
 * Guarantees:
 * - Unknown top-level keys (and untouched entries inside patched sections)
 *   survive byte-for-byte.
 * - Newly created files and newly added/changed entries use canonical sorted
 *   keys, 2-space indent, one entry per line, and trailing newline.
 */
export function spliceVaultConfigJson(
  rawText: string | null,
  opts: {
    sectionPatches: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    formatVersion: string;
    minReaderVersion: string;
  },
): string {
  if (rawText === null) {
    const fresh: Record<string, unknown> = {
      formatVersion: opts.formatVersion,
      minReaderVersion: opts.minReaderVersion,
      folderIcons: {},
      dashboards: {},
    };
    for (const [section, entries] of Object.entries(opts.sectionPatches)) {
      if (isUnsafeConfigKey(section)) continue;
      const target: Record<string, unknown> =
        section === 'folderIcons' || section === 'dashboards'
          ? { ...(fresh[section] as Record<string, unknown>) }
          : {};
      for (const [entryKey, entryVal] of Object.entries(entries)) {
        if (isUnsafeConfigKey(entryKey)) continue;
        if (entryVal === null) {
          delete target[entryKey];
        } else if (entryVal !== undefined) {
          target[entryKey] = entryVal;
        }
      }
      fresh[section] = target;
    }
    return serializeVaultConfigCanonical(fresh);
  }

  const topMembers = scanJsonObjectMembers(rawText);
  if (!topMembers) {
    throw new Error('Cannot splice malformed vault.json.');
  }
  const topByKey = new Map(topMembers.map((m) => [m.key, m]));
  const changedTop = new Map<string, string>();

  // Only touch formatVersion / minReaderVersion if missing or actually changed.
  const existingV = topByKey.get('formatVersion');
  const nextVRaw = JSON.stringify(opts.formatVersion);
  if (!existingV || existingV.rawValue !== nextVRaw) {
    changedTop.set('formatVersion', nextVRaw);
  }
  const existingMin = topByKey.get('minReaderVersion');
  const nextMinRaw = JSON.stringify(opts.minReaderVersion);
  if (!existingMin || existingMin.rawValue !== nextMinRaw) {
    changedTop.set('minReaderVersion', nextMinRaw);
  }

  for (const [section, patchEntries] of Object.entries(opts.sectionPatches)) {
    if (isUnsafeConfigKey(section)) continue;
    const existingSection = topByKey.get(section);
    const changedSub = new Map<string, string>();
    const deletedSub = new Set<string>();
    for (const [entryKey, entryVal] of Object.entries(patchEntries)) {
      if (isUnsafeConfigKey(entryKey)) continue;
      if (entryVal === null) {
        deletedSub.add(entryKey);
      } else if (entryVal !== undefined) {
        changedSub.set(entryKey, serializeJsonValueCanonical(entryVal, 2));
      }
    }
    if (changedSub.size === 0 && deletedSub.size === 0) continue;

    if (existingSection && scanJsonObjectMembers(existingSection.rawValue) !== null) {
      const patchedSection = buildPatchedJsonObject(
        existingSection.rawValue,
        changedSub,
        deletedSub,
        1,
      );
      if (patchedSection !== null && patchedSection !== existingSection.rawValue) {
        changedTop.set(section, patchedSection);
      }
    } else {
      // Section absent or non-object: serialize freshly in canonical sorted order.
      const obj: Record<string, unknown> = {};
      for (const [entryKey, entryVal] of Object.entries(patchEntries)) {
        if (isUnsafeConfigKey(entryKey)) continue;
        if (entryVal !== null && entryVal !== undefined) {
          obj[entryKey] = entryVal;
        }
      }
      changedTop.set(section, serializeJsonValueCanonical(obj, 1));
    }
  }

  if (changedTop.size === 0) {
    return rawText;
  }

  const patched = buildPatchedJsonObject(rawText, changedTop, new Set(), 0);
  if (patched === null) {
    throw new Error('Failed to splice vault.json.');
  }
  return patched.endsWith('\n') ? patched : `${patched}\n`;
}
