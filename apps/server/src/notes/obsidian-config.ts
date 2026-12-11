import fs from 'node:fs';
import path from 'node:path';
import {
  CALENDAR_WEEK_START_OPTIONS,
  DEFAULT_OBSIDIAN_CALENDAR_PLUGIN_CONFIG,
  DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
  DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  DEFAULT_WEEKLY_NOTE_FORMAT,
  type CalendarWeekStart,
  type DayPlannerEventFormat,
  type DayPlannerFirstDayOfWeek,
  type ObsidianCalendarPluginConfig,
  type ObsidianDailyNotesConfig,
  type ObsidianDayPlannerConfig,
  type ObsidianExcalidrawConfig,
  type ObsidianNewFileLocation,
  type ObsidianVaultConfig,
} from '@pocketagent/protocol';
import { openNoFollow } from '../fs-safe.js';
import { isContained } from '../workspaces/index.js';

/**
 * PA-188 (Notes 1): Read-only reader for Obsidian vault configuration under
 * `.obsidian/`. PocketAgent treats `.obsidian/` as strictly hidden and
 * read-only — nothing in this module (or anywhere else in the server) ever
 * creates or writes files under `.obsidian/`.
 */

const MAX_OBSIDIAN_JSON_BYTES = 64 * 1024;
/** Excalidraw's `data.json` can embed stencil libraries and custom pens (often > 64 KiB). */
const MAX_EXCALIDRAW_DATA_JSON_BYTES = 2 * 1024 * 1024;

export const DEFAULT_OBSIDIAN_VAULT_CONFIG: ObsidianVaultConfig = {
  newFileLocation: 'root',
  newFileFolderPath: '',
  attachmentFolderPath: '',
  linkStyle: 'wikilink',
  dailyNotes: null,
};

/**
 * True when any path segment is `.obsidian` (case-insensitive so macOS and
 * Windows case-folding cannot smuggle `.Obsidian/` past the guard).
 */
export function isObsidianPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  for (const part of normalized.split('/')) {
    if (part.toLowerCase() === '.obsidian') return true;
  }
  return false;
}

function isDisallowedObsidianSegment(part: string): boolean {
  const lower = part.toLowerCase();
  return (
    !part ||
    part === '.' ||
    part === '..' ||
    part.startsWith('.') ||
    lower === '.obsidian' ||
    lower === '.git' ||
    lower === '.worktrees' ||
    lower.startsWith('.pocketagent')
  );
}

/**
 * Sanitizes a vault-relative folder path from Obsidian JSON settings.
 * Returns `''` if the value is empty or attempts traversal / protected metadata access.
 */
function sanitizeRelativeFolder(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.') return '';
  if (trimmed.includes('\0')) return '';
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (isDisallowedObsidianSegment(part)) {
      return '';
    }
  }
  return parts.join('/');
}

/**
 * Sanitizes Obsidian's `attachmentFolderPath` setting, which supports four
 * conventions:
 * - `''` or `'/'`: vault root
 * - `'.'`: same folder as the current note
 * - `'./assets'`: subfolder relative to the current note's folder
 * - `'assets/images'`: vault-relative folder
 */
function sanitizeAttachmentFolder(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/') return '';
  if (trimmed === '.' || trimmed === './') return '.';
  if (trimmed.includes('\0')) return '';

  const relativeToCurrent = trimmed.startsWith('./');
  const rest = relativeToCurrent ? trimmed.slice(2).replace(/^\/+|\/+$/g, '') : trimmed.replace(/^\/+|\/+$/g, '');
  if (!rest) return relativeToCurrent ? '.' : '';

  const parts = rest.split('/');
  for (const part of parts) {
    if (isDisallowedObsidianSegment(part)) {
      return '';
    }
  }
  return relativeToCurrent ? `./${parts.join('/')}` : parts.join('/');
}

function readObsidianJsonFileWithLimit(
  vaultRealPath: string,
  maxBytes: number,
  ...relSegments: string[]
): Record<string, unknown> | null {
  const obsidianDir = path.join(vaultRealPath, '.obsidian');
  let obsidianReal: string;
  try {
    obsidianReal = fs.realpathSync(obsidianDir);
  } catch {
    return null;
  }
  if (!isContained(vaultRealPath, obsidianReal)) return null;

  // Walk intermediate subdirectories (e.g. `plugins/calendar`) verifying containment
  // at every step so a symlinked plugin directory cannot escape the vault.
  let dirReal = obsidianReal;
  for (let i = 0; i < relSegments.length - 1; i++) {
    const nextDir = path.join(dirReal, relSegments[i]!);
    try {
      const resolved = fs.realpathSync(nextDir);
      if (!isContained(vaultRealPath, resolved)) return null;
      dirReal = resolved;
    } catch {
      return null;
    }
  }

  const fileName = relSegments[relSegments.length - 1];
  if (!fileName) return null;
  const filePath = path.join(dirReal, fileName);
  let fd: number;
  try {
    fd = openNoFollow(filePath, fs.constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(stat.size);
    const n = fs.readSync(fd, buf, 0, stat.size, 0);
    const parsed: unknown = JSON.parse(buf.subarray(0, n).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function readObsidianJsonFile(vaultRealPath: string, ...relSegments: string[]): Record<string, unknown> | null {
  return readObsidianJsonFileWithLimit(vaultRealPath, MAX_OBSIDIAN_JSON_BYTES, ...relSegments);
}

function parseNewFileLocation(raw: unknown): ObsidianNewFileLocation {
  if (raw === 'root' || raw === 'current' || raw === 'folder') return raw;
  return 'root';
}

function parseDailyNotes(raw: Record<string, unknown> | null): ObsidianDailyNotesConfig | null {
  if (!raw) return null;
  const folder = sanitizeRelativeFolder(raw.folder);
  const format = typeof raw.format === 'string' && raw.format.trim() ? raw.format.trim().slice(0, 120) : 'YYYY-MM-DD';
  const template = sanitizeRelativeFolder(raw.template);
  return { folder, format, template };
}

export type ObsidianNewLinkFormat = 'shortest' | 'relative' | 'absolute';

/**
 * PA-193 (Notes 6): Reads Obsidian's `newLinkFormat` setting from
 * `.obsidian/app.json` strictly read-only (`'shortest'` default). Kept as a
 * separate helper so `ObsidianVaultConfig`'s existing shape stays untouched.
 */
export function readObsidianLinkFormat(vaultRealPath: string): ObsidianNewLinkFormat {
  const appJson = readObsidianJsonFile(vaultRealPath, 'app.json');
  const raw = appJson?.newLinkFormat;
  if (raw === 'shortest' || raw === 'relative' || raw === 'absolute') {
    return raw;
  }
  return 'shortest';
}

/**
 * PA-195 (Notes 8): Reads the raw `folder` field from `.obsidian/daily-notes.json`
 * strictly read-only so quick capture can refuse hidden/disallowed folders
 * (e.g. `.daily`) explicitly rather than silently redirecting to vault root.
 */
export function readRawObsidianDailyNotesFolder(vaultRealPath: string): string | null {
  const dailyNotesJson = readObsidianJsonFile(vaultRealPath, 'daily-notes.json');
  if (!dailyNotesJson || typeof dailyNotesJson.folder !== 'string') return null;
  const trimmed = dailyNotesJson.folder.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Reads `.obsidian/app.json` and `.obsidian/daily-notes.json` strictly
 * read-only and returns sanitized vault configuration with safe defaults.
 */
export function readObsidianVaultConfig(vaultRealPath: string): ObsidianVaultConfig {
  const appJson = readObsidianJsonFile(vaultRealPath, 'app.json');
  const dailyNotesJson = readObsidianJsonFile(vaultRealPath, 'daily-notes.json');

  const newFileLocation = parseNewFileLocation(appJson?.newFileLocation);
  const newFileFolderPath = sanitizeRelativeFolder(appJson?.newFileFolderPath);
  const attachmentFolderPath = sanitizeAttachmentFolder(appJson?.attachmentFolderPath);
  const linkStyle = appJson?.useMarkdownLinks === true ? 'markdown' : 'wikilink';
  const dailyNotes = parseDailyNotes(dailyNotesJson);

  return {
    newFileLocation,
    newFileFolderPath,
    attachmentFolderPath,
    linkStyle,
    dailyNotes,
  };
}

const WEEK_START_SET = new Set<string>(CALENDAR_WEEK_START_OPTIONS);
const DP_FIRST_DAY_SET = new Set<string>(['monday', 'sunday', 'saturday', 'friday']);

function parsePositiveInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const n = Math.trunc(raw);
  if (n < min || n > max) return fallback;
  return n;
}

/**
 * PA-207 (Notes v2 5): Strictly read-only reader for Liam Cain's Calendar
 * plugin v1.5.10 (`.obsidian/plugins/calendar/data.json`).
 */
export function readObsidianCalendarPluginConfig(vaultRealPath: string): ObsidianCalendarPluginConfig {
  const raw = readObsidianJsonFile(vaultRealPath, 'plugins', 'calendar', 'data.json');
  if (!raw) {
    return { ...DEFAULT_OBSIDIAN_CALENDAR_PLUGIN_CONFIG };
  }

  const weekStartRaw = typeof raw.weekStart === 'string' ? raw.weekStart.trim().toLowerCase() : '';
  const weekStart: CalendarWeekStart = WEEK_START_SET.has(weekStartRaw)
    ? (weekStartRaw as CalendarWeekStart)
    : DEFAULT_OBSIDIAN_CALENDAR_PLUGIN_CONFIG.weekStart;

  const weeklyNoteFormat =
    typeof raw.weeklyNoteFormat === 'string' && raw.weeklyNoteFormat.trim().length > 0
      ? raw.weeklyNoteFormat.trim().slice(0, 120)
      : DEFAULT_WEEKLY_NOTE_FORMAT;

  return {
    present: true,
    weekStart,
    showWeeklyNote: typeof raw.showWeeklyNote === 'boolean' ? raw.showWeeklyNote : false,
    weeklyNoteFormat,
    weeklyNoteFolder: sanitizeRelativeFolder(raw.weeklyNoteFolder),
    weeklyNoteTemplate: sanitizeRelativeFolder(raw.weeklyNoteTemplate),
    wordsPerDot: parsePositiveInt(raw.wordsPerDot, 250, 1, 100_000),
    shouldConfirmBeforeCreate:
      typeof raw.shouldConfirmBeforeCreate === 'boolean' ? raw.shouldConfirmBeforeCreate : true,
    localeOverride:
      typeof raw.localeOverride === 'string' && raw.localeOverride.trim().length > 0
        ? raw.localeOverride.trim().slice(0, 64)
        : 'system-default',
  };
}

/**
 * PA-207 (Notes v2 5): Strictly read-only reader for Ivan Lednev's Day Planner
 * plugin v0.35.1 (`.obsidian/plugins/obsidian-day-planner/data.json`).
 */
export function readObsidianDayPlannerConfig(vaultRealPath: string): ObsidianDayPlannerConfig {
  const raw = readObsidianJsonFile(vaultRealPath, 'plugins', 'obsidian-day-planner', 'data.json');
  if (!raw) {
    return { ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG };
  }

  // Note: `plannerHeading: ""` is explicitly valid in Day Planner v0.35.1 and
  // means "scan the entire daily note", so only fall back to `'Day planner'`
  // when the key is missing or non-string.
  const plannerHeading =
    typeof raw.plannerHeading === 'string'
      ? raw.plannerHeading.trim().slice(0, 200)
      : DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG.plannerHeading;

  const eventFormatOnCreation: DayPlannerEventFormat =
    raw.eventFormatOnCreation === 'bullet' || raw.eventFormatOnCreation === 'task'
      ? raw.eventFormatOnCreation
      : DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG.eventFormatOnCreation;

  const taskStatusOnCreation =
    typeof raw.taskStatusOnCreation === 'string' && raw.taskStatusOnCreation.length === 1
      ? raw.taskStatusOnCreation
      : DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG.taskStatusOnCreation;

  const firstDayRaw =
    typeof raw.firstDayOfWeek === 'string' ? raw.firstDayOfWeek.trim().toLowerCase() : '';
  const firstDayOfWeek: DayPlannerFirstDayOfWeek = DP_FIRST_DAY_SET.has(firstDayRaw)
    ? (firstDayRaw as DayPlannerFirstDayOfWeek)
    : DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG.firstDayOfWeek;

  const timestampFormat =
    typeof raw.timestampFormat === 'string' && raw.timestampFormat.trim().length > 0
      ? raw.timestampFormat.trim().slice(0, 64)
      : DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG.timestampFormat;

  return {
    present: true,
    plannerHeading,
    plannerHeadingLevel: parsePositiveInt(raw.plannerHeadingLevel, 1, 1, 6),
    startHour: parsePositiveInt(raw.startHour, 6, 0, 23),
    timestampFormat,
    defaultDurationMinutes: parsePositiveInt(raw.defaultDurationMinutes, 30, 5, 720),
    minimalDurationMinutes: parsePositiveInt(raw.minimalDurationMinutes, 10, 5, 240),
    snapStepMinutes: parsePositiveInt(raw.snapStepMinutes, 10, 1, 60),
    extendDurationUntilNext:
      typeof raw.extendDurationUntilNext === 'boolean' ? raw.extendDurationUntilNext : false,
    eventFormatOnCreation,
    taskStatusOnCreation,
    showCompletedTasks:
      typeof raw.showCompletedTasks === 'boolean' ? raw.showCompletedTasks : true,
    firstDayOfWeek,
  };
}

/**
 * PA-209 (Notes v2 7): Strictly read-only reader for Zsolt Viczian's Excalidraw
 * plugin v2.29.4 (`.obsidian/plugins/obsidian-excalidraw-plugin/data.json`).
 *
 * Defaults match v2.29.4 `src/core/settingsDefaults.ts`:
 * - `folder`: `"Excalidraw"`
 * - `drawingFilenamePrefix`: `"Drawing "`
 * - `drawingFilenameDateTime`: `"YYYY-MM-DD HH.mm.ss"`
 * - `useExcalidrawExtension`: `true`
 * - `compress`: `true`
 * - `compatibilityMode`: `false`
 */
export function readObsidianExcalidrawConfig(vaultRealPath: string): ObsidianExcalidrawConfig {
  const raw = readObsidianJsonFileWithLimit(
    vaultRealPath,
    MAX_EXCALIDRAW_DATA_JSON_BYTES,
    'plugins',
    'obsidian-excalidraw-plugin',
    'data.json',
  );
  if (!raw) {
    return { ...DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG };
  }

  // `folder` can be explicitly `""` (vault root) or a subfolder path.
  const folder =
    typeof raw.folder === 'string'
      ? raw.folder.trim() === '' || raw.folder.trim() === '/'
        ? ''
        : sanitizeRelativeFolder(raw.folder) || DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.folder
      : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.folder;

  // Preserve intentional trailing space in prefix (e.g. `"Drawing "`).
  const drawingFilenamePrefix =
    typeof raw.drawingFilenamePrefix === 'string'
      ? raw.drawingFilenamePrefix.replace(/[\x00-\x1f\x7f/\\]/g, '').slice(0, 80)
      : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.drawingFilenamePrefix;

  const drawingFilenameDateTime =
    typeof raw.drawingFilenameDateTime === 'string'
      ? raw.drawingFilenameDateTime.replace(/[\x00-\x1f\x7f/\\]/g, '').slice(0, 80)
      : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.drawingFilenameDateTime;

  return {
    present: true,
    folder,
    drawingFilenamePrefix,
    drawingFilenameDateTime,
    useExcalidrawExtension:
      typeof raw.useExcalidrawExtension === 'boolean'
        ? raw.useExcalidrawExtension
        : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.useExcalidrawExtension,
    compress:
      typeof raw.compress === 'boolean'
        ? raw.compress
        : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.compress,
    compatibilityMode:
      typeof raw.compatibilityMode === 'boolean'
        ? raw.compatibilityMode
        : DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG.compatibilityMode,
  };
}
