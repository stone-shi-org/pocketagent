import fs from 'node:fs';
import path from 'node:path';
import { openNoFollow } from '../fs-safe.js';
import {
  addDaysIso,
  DEFAULT_DAILY_NOTE_FORMAT,
  diffIsoDays,
  expandObsidianTemplate,
  formatIsoDateParts,
  getCalendarWeekInfo,
  isoDateToLocalDateParts,
  isValidIsoDate,
  parseDayPlannerBlocksFromMarkdown,
  resolveCalendarWeekStartDow,
  resolveLocalDateParts,
  resolvePeriodicNoteDestination,
  resolveVaultPeriodicNoteRules,
  spliceDayPlannerBlockTimeInMarkdown,
  spliceDayPlannerBlockToggleInMarkdown,
  spliceInsertDayPlannerBlockInMarkdown,
  validateCaptureFolderPath,
  validateDailyNoteDestination,
  type CalendarDaySummary,
  type CalendarPeriodicNotePresence,
  type CalendarRangeResponse,
  type CreateDayPlannerBlockRequest,
  type CreateDayPlannerBlockResponse,
  type DayPlannerBlock,
  type DocWorkspace,
  type NoteTaskItem,
  type ObsidianDailyNotesConfig,
  type OpenPeriodicNoteRequest,
  type OpenPeriodicNoteResponse,
  type UpdateDayPlannerBlockRequest,
  type UpdateDayPlannerBlockResponse,
} from '@pocketagent/protocol';
import {
  DocVersionConflictError,
  DocWorkspaceAlreadyExistsError,
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { isContained } from '../workspaces/index.js';
import {
  isObsidianPath,
  readObsidianCalendarPluginConfig,
  readObsidianDayPlannerConfig,
  readObsidianVaultConfig,
  readRawObsidianDailyNotesFolder,
} from './obsidian-config.js';
import type { NotesSyncService } from './sync.js';
import type { NotesTaskIndexService } from './task-index.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-207 (Notes v2 5): Calendar & Day Planner backend service.
 *
 * Strictly a view over existing vault files + read-only `.obsidian/` plugin
 * configs (Daily Notes, Calendar v1.5.10, Day Planner v0.35.1) + optional
 * monthly/yearly note settings in `.pocketagent-notes/vault.json`.
 *
 * All writes use minimal byte-preserving line splices with `baseVersion`
 * optimistic concurrency under `NotesSyncService`'s vault write lock.
 */

const MAX_CALENDAR_SPAN_DAYS = 400;
const MAX_TEMPLATE_BYTES = 512 * 1024;

export interface NotesCalendarServiceOptions {
  docWorkspaces: DocWorkspaceService;
  notesTasks: NotesTaskIndexService;
  notesVaultConfig: NotesVaultConfigService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export interface GetCalendarRangeQuery {
  from: string;
  to: string;
  includeBlocks?: boolean;
  includeTasks?: boolean;
  timeZone?: string;
  timezoneOffsetMinutes?: number;
}

function readVaultTemplateSafely(vaultRealPath: string, templateRel: string): string | null {
  const cleaned = templateRel.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return null;
  const candidates = cleaned.toLowerCase().endsWith('.md') ? [cleaned] : [`${cleaned}.md`, cleaned];

  for (const rel of candidates) {
    if (isObsidianPath(rel) || isProtectedWorkspacePath(rel)) continue;
    const candidateAbs = path.join(vaultRealPath, ...rel.split('/'));
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(candidateAbs);
    } catch {
      continue;
    }
    if (!isContained(vaultRealPath, realTarget)) continue;
    let fd: number;
    try {
      fd = openNoFollow(realTarget, fs.constants.O_RDONLY);
    } catch {
      continue;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_TEMPLATE_BYTES) continue;
      if (stat.size === 0) return '';
      const buf = Buffer.allocUnsafe(stat.size);
      const n = fs.readSync(fd, buf, 0, stat.size, 0);
      return buf.subarray(0, n).toString('utf8');
    } catch {
      continue;
    } finally {
      fs.closeSync(fd);
    }
  }
  return null;
}

function normalizeDailyNotesConfig(
  raw: ObsidianDailyNotesConfig | null,
  rawFolderOverride: string | null,
): ObsidianDailyNotesConfig {
  const base: ObsidianDailyNotesConfig = raw ?? {
    folder: '',
    format: DEFAULT_DAILY_NOTE_FORMAT,
    template: '',
  };
  return rawFolderOverride && !validateCaptureFolderPath(rawFolderOverride, { allowEmpty: true }).ok
    ? { ...base, invalidFolder: rawFolderOverride }
    : base;
}

function isMissingNoteError(err: unknown): boolean {
  if (err instanceof DocWorkspaceNotFoundError) return true;
  if (err instanceof DocWorkspaceValidationError && err.message.startsWith('Path does not exist:')) {
    return true;
  }
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function collectTaskDatesInRange(task: NoteTaskItem, fromIso: string, toIso: string): string[] {
  const dates = new Set<string>();
  if (task.due && task.due >= fromIso && task.due <= toIso) dates.add(task.due);
  if (task.scheduled && task.scheduled >= fromIso && task.scheduled <= toIso) dates.add(task.scheduled);
  if (task.start && task.start >= fromIso && task.start <= toIso) dates.add(task.start);
  return [...dates];
}

export class NotesCalendarService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesTasks: NotesTaskIndexService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly now: () => Date;
  private notesSync: NotesSyncService | null = null;

  constructor(opts: NotesCalendarServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.notesTasks = opts.notesTasks;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => new Date());
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  private requireNotesVault(vaultId: string): { ws: DocWorkspace; realPath: string } {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    let realPath = ws.path;
    try {
      realPath = fs.realpathSync(ws.path);
    } catch {
      realPath = ws.path;
    }
    return { ws, realPath };
  }

  private assertEditableNotePath(relPath: string): void {
    if (isObsidianPath(relPath)) {
      throw new DocWorkspaceValidationError(
        'Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.',
      );
    }
    if (isProtectedWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(
        `Access to protected vault metadata path is not allowed: ${relPath}`,
      );
    }
  }

  private runUnderSyncLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
    if (this.notesSync) {
      return this.notesSync.withVaultWriteLock(vaultId, fn);
    }
    return fn();
  }

  private readConfigs(vaultId: string, vaultRealPath: string) {
    const obsidianVault = readObsidianVaultConfig(vaultRealPath);
    const rawDailyFolder = readRawObsidianDailyNotesFolder(vaultRealPath);
    const dailyNotes = normalizeDailyNotesConfig(obsidianVault.dailyNotes, rawDailyFolder);
    const calendarPlugin = readObsidianCalendarPluginConfig(vaultRealPath);
    const obsidianDayPlanner = readObsidianDayPlannerConfig(vaultRealPath);
    const vaultCfgResp = this.notesVaultConfig.getConfig(vaultId);
    const periodicRules = resolveVaultPeriodicNoteRules(vaultCfgResp.config.calendar);
    const dayPlanner =
      periodicRules.dayPlannerEventFormat !== null
        ? { ...obsidianDayPlanner, eventFormatOnCreation: periodicRules.dayPlannerEventFormat }
        : obsidianDayPlanner;
    const weekStartDow = resolveCalendarWeekStartDow(
      calendarPlugin.weekStart,
      calendarPlugin.localeOverride,
    );
    return {
      dailyNotes,
      rawDailyFolder,
      calendarPlugin,
      dayPlanner,
      weekStartDow,
      ...periodicRules,
    };
  }

  async getCalendarRange(vaultId: string, query: GetCalendarRangeQuery): Promise<CalendarRangeResponse> {
    const { realPath } = this.requireNotesVault(vaultId);

    if (!isValidIsoDate(query.from) || !isValidIsoDate(query.to)) {
      throw new DocWorkspaceValidationError('Query parameters "from" and "to" must be valid YYYY-MM-DD dates.');
    }
    const spanDays = diffIsoDays(query.from, query.to);
    if (spanDays < 0) {
      throw new DocWorkspaceValidationError('"to" date must be on or after "from" date.');
    }
    if (spanDays > MAX_CALENDAR_SPAN_DAYS) {
      throw new DocWorkspaceValidationError(
        `Calendar range cannot exceed ${MAX_CALENDAR_SPAN_DAYS} days (requested ${spanDays + 1}).`,
      );
    }

    const configs = this.readConfigs(vaultId, realPath);
    const nowParts = resolveLocalDateParts(this.now(), {
      timeZone: query.timeZone,
      timezoneOffsetMinutes: query.timezoneOffsetMinutes,
    });
    const today = formatIsoDateParts(nowParts.year, nowParts.month, nowParts.day);

    // Index existing files once (exact path + case-insensitive fallback for case-insensitive FS).
    const fileListing = this.docWorkspaces.listFiles(vaultId);
    const exactFiles = new Set<string>();
    const lowerToExact = new Map<string, string>();
    for (const entry of fileListing.entries) {
      if (entry.isDir) continue;
      exactFiles.add(entry.path);
      const lower = entry.path.toLowerCase();
      if (!lowerToExact.has(lower)) {
        lowerToExact.set(lower, entry.path);
      }
    }

    const findExistingPath = (expectedRelPath: string): string | null => {
      if (exactFiles.has(expectedRelPath)) return expectedRelPath;
      return lowerToExact.get(expectedRelPath.toLowerCase()) ?? null;
    };

    const includeTasks = query.includeTasks !== false;
    const includeBlocks = query.includeBlocks === true;
    const tasks = includeTasks ? this.notesTasks.listDatedTasksInRange(vaultId, query.from, query.to) : [];

    // Aggregate per-day task counts.
    const taskCountsByDay = new Map<string, { total: number; open: number; completed: number }>();
    for (const task of tasks) {
      for (const d of collectTaskDatesInRange(task, query.from, query.to)) {
        let bucket = taskCountsByDay.get(d);
        if (!bucket) {
          bucket = { total: 0, open: 0, completed: 0 };
          taskCountsByDay.set(d, bucket);
        }
        bucket.total += 1;
        if (task.status === 'done') {
          bucket.completed += 1;
        } else if (task.status !== 'cancelled') {
          bucket.open += 1;
        }
      }
    }

    const days: CalendarDaySummary[] = [];
    const blocks: DayPlannerBlock[] = [];
    const seenWeeks = new Map<string, CalendarPeriodicNotePresence>();
    const seenMonths = new Map<string, CalendarPeriodicNotePresence>();
    const seenYears = new Map<string, CalendarPeriodicNotePresence>();

    for (let offset = 0; offset <= spanDays; offset++) {
      const dateIso = addDaysIso(query.from, offset);
      const parts = isoDateToLocalDateParts(dateIso);

      // Daily note resolution
      const dailyResolved = resolvePeriodicNoteDestination('daily', configs.dailyNotes, parts);
      const expectedDailyPath = dailyResolved.ok
        ? dailyResolved.resolved.relPath
        : `${dateIso}.md`;
      const existingDailyPath = findExistingPath(expectedDailyPath);

      let dailyVersion: string | null = null;
      let blockCount = 0;

      if (includeBlocks && existingDailyPath) {
        try {
          const doc = await this.docWorkspaces.readTextFile(vaultId, existingDailyPath);
          dailyVersion = doc.version;
          const parsedBlocks = parseDayPlannerBlocksFromMarkdown(doc.content, {
            date: dateIso,
            path: doc.path,
            fileVersion: doc.version,
            settings: configs.dayPlanner,
          });
          blockCount = parsedBlocks.length;
          blocks.push(...parsedBlocks);
        } catch (err) {
          this.logger?.warn({ err, vaultId, path: existingDailyPath }, 'skipping unreadable daily note for calendar');
        }
      }

      const counts = taskCountsByDay.get(dateIso);
      if (existingDailyPath || counts || blockCount > 0) {
        days.push({
          date: dateIso,
          dailyNotePath: existingDailyPath,
          expectedDailyNotePath: expectedDailyPath,
          dailyNoteExists: existingDailyPath !== null,
          dailyNoteVersion: dailyVersion,
          taskCount: counts?.total ?? 0,
          openTaskCount: counts?.open ?? 0,
          completedTaskCount: counts?.completed ?? 0,
          blockCount,
        });
      }

      // Weekly note presence (one entry per calendar week touching `[from, to]`).
      const weekInfo = getCalendarWeekInfo(dateIso, configs.weekStartDow);
      if (!seenWeeks.has(weekInfo.weekStartIso)) {
        const weekStartParts = isoDateToLocalDateParts(weekInfo.weekStartIso);
        const weekResolved = resolvePeriodicNoteDestination(
          'weekly',
          {
            folder: configs.calendarPlugin.weeklyNoteFolder,
            format: configs.calendarPlugin.weeklyNoteFormat,
          },
          weekStartParts,
          { weekStartDow: configs.weekStartDow },
        );
        if (weekResolved.ok) {
          const existingWeekPath = findExistingPath(weekResolved.resolved.relPath);
          seenWeeks.set(weekInfo.weekStartIso, {
            key: weekInfo.weekStartIso,
            date: weekInfo.weekStartIso,
            path: existingWeekPath ?? weekResolved.resolved.relPath,
            exists: existingWeekPath !== null,
            weekNumber: weekInfo.week,
            weekYear: weekInfo.weekYear,
          });
        }
      }

      // Optional monthly notes (off by default unless enabled in vault.json).
      if (configs.monthlyNote.enabled) {
        const monthKey = dateIso.slice(0, 7);
        if (!seenMonths.has(monthKey)) {
          const monthParts = isoDateToLocalDateParts(`${monthKey}-01`);
          const monthResolved = resolvePeriodicNoteDestination('monthly', configs.monthlyNote, monthParts);
          if (monthResolved.ok) {
            const existingMonthPath = findExistingPath(monthResolved.resolved.relPath);
            seenMonths.set(monthKey, {
              key: monthKey,
              date: `${monthKey}-01`,
              path: existingMonthPath ?? monthResolved.resolved.relPath,
              exists: existingMonthPath !== null,
            });
          }
        }
      }

      // Optional yearly notes (off by default unless enabled in vault.json).
      if (configs.yearlyNote.enabled) {
        const yearKey = dateIso.slice(0, 4);
        if (!seenYears.has(yearKey)) {
          const yearParts = isoDateToLocalDateParts(`${yearKey}-01-01`);
          const yearResolved = resolvePeriodicNoteDestination('yearly', configs.yearlyNote, yearParts);
          if (yearResolved.ok) {
            const existingYearPath = findExistingPath(yearResolved.resolved.relPath);
            seenYears.set(yearKey, {
              key: yearKey,
              date: `${yearKey}-01-01`,
              path: existingYearPath ?? yearResolved.resolved.relPath,
              exists: existingYearPath !== null,
            });
          }
        }
      }
    }

    return {
      vaultId,
      from: query.from,
      to: query.to,
      today,
      weekStartDow: configs.weekStartDow,
      dailyNotes: configs.dailyNotes,
      calendarPlugin: configs.calendarPlugin,
      dayPlanner: configs.dayPlanner,
      monthlyNote: configs.monthlyNote,
      yearlyNote: configs.yearlyNote,
      taskDragDateField: configs.taskDragDateField,
      days,
      weeklyNotes: [...seenWeeks.values()],
      monthlyNotes: [...seenMonths.values()],
      yearlyNotes: [...seenYears.values()],
      tasks,
      blocks,
    };
  }

  async openOrCreatePeriodicNote(
    vaultId: string,
    request: OpenPeriodicNoteRequest,
  ): Promise<OpenPeriodicNoteResponse> {
    const { realPath } = this.requireNotesVault(vaultId);
    const configs = this.readConfigs(vaultId, realPath);

    const nowParts = resolveLocalDateParts(this.now(), {
      timeZone: request.timeZone,
      timezoneOffsetMinutes: request.timezoneOffsetMinutes,
    });
    const clock = {
      hour: nowParts.hour,
      minute: nowParts.minute,
      second: nowParts.second,
      offsetMinutes: nowParts.offsetMinutes,
    };

    let targetDateIso = request.date;
    let templateRel = '';
    let resolvedPath: { relPath: string; title: string; folder: string; format: string };

    if (request.kind === 'daily') {
      const parts = isoDateToLocalDateParts(targetDateIso, clock);
      const check = validateDailyNoteDestination(configs.dailyNotes, parts, configs.rawDailyFolder);
      if (!check.ok) {
        throw new DocWorkspaceValidationError(check.error);
      }
      resolvedPath = check.resolved;
      templateRel = configs.dailyNotes.template;
    } else if (request.kind === 'weekly') {
      const weekInfo = getCalendarWeekInfo(targetDateIso, configs.weekStartDow);
      targetDateIso = weekInfo.weekStartIso;
      const parts = isoDateToLocalDateParts(targetDateIso, clock);
      const check = resolvePeriodicNoteDestination(
        'weekly',
        {
          folder: configs.calendarPlugin.weeklyNoteFolder,
          format: configs.calendarPlugin.weeklyNoteFormat,
        },
        parts,
        { weekStartDow: configs.weekStartDow },
      );
      if (!check.ok) {
        throw new DocWorkspaceValidationError(check.error);
      }
      resolvedPath = check.resolved;
      templateRel = configs.calendarPlugin.weeklyNoteTemplate;
    } else if (request.kind === 'monthly') {
      if (!configs.monthlyNote.enabled) {
        throw new DocWorkspaceValidationError(
          'Monthly notes are disabled in vault config (.pocketagent-notes/vault.json).',
        );
      }
      targetDateIso = `${request.date.slice(0, 7)}-01`;
      const parts = isoDateToLocalDateParts(targetDateIso, clock);
      const check = resolvePeriodicNoteDestination('monthly', configs.monthlyNote, parts);
      if (!check.ok) {
        throw new DocWorkspaceValidationError(check.error);
      }
      resolvedPath = check.resolved;
      templateRel = configs.monthlyNote.template;
    } else {
      if (!configs.yearlyNote.enabled) {
        throw new DocWorkspaceValidationError(
          'Yearly notes are disabled in vault config (.pocketagent-notes/vault.json).',
        );
      }
      targetDateIso = `${request.date.slice(0, 4)}-01-01`;
      const parts = isoDateToLocalDateParts(targetDateIso, clock);
      const check = resolvePeriodicNoteDestination('yearly', configs.yearlyNote, parts);
      if (!check.ok) {
        throw new DocWorkspaceValidationError(check.error);
      }
      resolvedPath = check.resolved;
      templateRel = configs.yearlyNote.template;
    }

    this.assertEditableNotePath(resolvedPath.relPath);
    const partsForTemplate = isoDateToLocalDateParts(targetDateIso, clock);

    // Check if the note already exists before taking a write lock.
    try {
      const existing = await this.docWorkspaces.readTextFile(vaultId, resolvedPath.relPath);
      return {
        ok: true,
        kind: request.kind,
        date: targetDateIso,
        path: existing.path,
        exists: true,
        created: false,
        createdFromTemplate: false,
        version: existing.version,
      };
    } catch (err) {
      if (!isMissingNoteError(err)) {
        throw err;
      }
    }

    if (!request.createIfMissing) {
      return {
        ok: true,
        kind: request.kind,
        date: targetDateIso,
        path: resolvedPath.relPath,
        exists: false,
        created: false,
        createdFromTemplate: false,
        version: null,
      };
    }

    return this.runUnderSyncLock(vaultId, async () => {
      try {
        const existing = await this.docWorkspaces.readTextFile(vaultId, resolvedPath.relPath);
        return {
          ok: true,
          kind: request.kind,
          date: targetDateIso,
          path: existing.path,
          exists: true,
          created: false,
          createdFromTemplate: false,
          version: existing.version,
        };
      } catch (err) {
        if (!isMissingNoteError(err)) {
          throw err;
        }
      }

      const templateRaw = readVaultTemplateSafely(realPath, templateRel);
      const initialContent =
        templateRaw !== null
          ? expandObsidianTemplate(templateRaw, {
              title: resolvedPath.title,
              format: resolvedPath.format,
              parts: partsForTemplate,
            })
          : `# ${resolvedPath.title}\n\n`;

      try {
        const created = await this.docWorkspaces.createTextFile(
          vaultId,
          resolvedPath.relPath,
          initialContent,
          'user',
        );
        return {
          ok: true,
          kind: request.kind,
          date: targetDateIso,
          path: created.path,
          exists: true,
          created: true,
          createdFromTemplate: templateRaw !== null,
          version: created.version,
        };
      } catch (err) {
        if (err instanceof DocWorkspaceAlreadyExistsError) {
          const raced = await this.docWorkspaces.readTextFile(vaultId, resolvedPath.relPath);
          return {
            ok: true,
            kind: request.kind,
            date: targetDateIso,
            path: raced.path,
            exists: true,
            created: false,
            createdFromTemplate: false,
            version: raced.version,
          };
        }
        throw err;
      }
    });
  }

  async createDayPlannerBlock(
    vaultId: string,
    request: CreateDayPlannerBlockRequest,
  ): Promise<CreateDayPlannerBlockResponse> {
    if (request.endMinutes <= request.startMinutes) {
      throw new DocWorkspaceValidationError('Block end time must be after start time.');
    }
    const { realPath } = this.requireNotesVault(vaultId);
    const configs = this.readConfigs(vaultId, realPath);

    const nowParts = resolveLocalDateParts(this.now(), {
      timeZone: request.timeZone,
      timezoneOffsetMinutes: request.timezoneOffsetMinutes,
    });
    const parts = isoDateToLocalDateParts(request.date, {
      hour: nowParts.hour,
      minute: nowParts.minute,
      second: nowParts.second,
      offsetMinutes: nowParts.offsetMinutes,
    });

    const dailyCheck = validateDailyNoteDestination(configs.dailyNotes, parts, configs.rawDailyFolder);
    if (!dailyCheck.ok) {
      throw new DocWorkspaceValidationError(dailyCheck.error);
    }
    const daily = dailyCheck.resolved;
    this.assertEditableNotePath(daily.relPath);

    const blockSettings = request.format
      ? { ...configs.dayPlanner, eventFormatOnCreation: request.format }
      : configs.dayPlanner;

    return this.runUnderSyncLock(vaultId, async () => {
      const creatable = this.docWorkspaces.resolveCreatablePath(vaultId, daily.relPath);
      const existsNow = fs.existsSync(creatable.absPath);

      if (!existsNow) {
        if (request.baseVersion) {
          throw new DocVersionConflictError(
            `Daily note "${daily.relPath}" was deleted since last read.`,
          );
        }
        const templateRaw = readVaultTemplateSafely(realPath, configs.dailyNotes.template);
        const baseContent =
          templateRaw !== null
            ? expandObsidianTemplate(templateRaw, {
                title: daily.title,
                format: daily.format,
                parts,
              })
            : '';
        const inserted = spliceInsertDayPlannerBlockInMarkdown(baseContent, {
          startMinutes: request.startMinutes,
          endMinutes: request.endMinutes,
          title: request.title,
          settings: blockSettings,
        });
        const created = await this.docWorkspaces.createTextFile(
          vaultId,
          daily.relPath,
          inserted.content,
          'user',
        );
        const parsed = parseDayPlannerBlocksFromMarkdown(inserted.content, {
          date: request.date,
          path: created.path,
          fileVersion: created.version,
          settings: configs.dayPlanner,
        });
        const block =
          parsed.find((b) => b.line === inserted.insertedLine) ?? parsed[parsed.length - 1];
        if (!block) {
          throw new DocWorkspaceValidationError('Created block could not be parsed back from daily note.');
        }
        return {
          ok: true,
          path: created.path,
          createdNote: true,
          createdFromTemplate: templateRaw !== null,
          version: created.version,
          block,
        };
      }

      const existing = await this.docWorkspaces.readTextFile(vaultId, daily.relPath);
      if (!request.baseVersion || existing.version !== request.baseVersion) {
        throw new DocVersionConflictError(
          request.baseVersion
            ? `Daily note "${existing.path}" changed since last read.`
            : `Daily note "${existing.path}" already exists; baseVersion is required.`,
          {
            currentVersion: existing.version,
            actor: existing.lastActor ?? 'external',
            actorLabel: existing.lastActor ?? 'external',
            changedAt: existing.lastUpdatedAt ?? Math.floor(existing.mtimeMs),
          },
        );
      }

      const inserted = spliceInsertDayPlannerBlockInMarkdown(existing.content, {
        startMinutes: request.startMinutes,
        endMinutes: request.endMinutes,
        title: request.title,
        settings: blockSettings,
      });
      const saved = await this.docWorkspaces.saveTextFile(
        vaultId,
        existing.path,
        inserted.content,
        request.baseVersion,
        'user',
      );
      const parsed = parseDayPlannerBlocksFromMarkdown(inserted.content, {
        date: request.date,
        path: existing.path,
        fileVersion: saved.version,
        settings: configs.dayPlanner,
      });
      const block =
        parsed.find((b) => b.line === inserted.insertedLine) ?? parsed[parsed.length - 1];
      if (!block) {
        throw new DocWorkspaceValidationError('Created block could not be parsed back from daily note.');
      }
      return {
        ok: true,
        path: existing.path,
        createdNote: false,
        createdFromTemplate: false,
        version: saved.version,
        block,
      };
    });
  }

  async updateDayPlannerBlock(
    vaultId: string,
    request: UpdateDayPlannerBlockRequest,
  ): Promise<UpdateDayPlannerBlockResponse> {
    const { realPath } = this.requireNotesVault(vaultId);
    this.assertEditableNotePath(request.path);

    const hasTimeChange =
      request.startMinutes !== undefined || request.endMinutes !== undefined;
    const hasToggle =
      request.toggleCompleted === true || request.targetStatusChar !== undefined;
    if (!hasTimeChange && !hasToggle) {
      throw new DocWorkspaceValidationError(
        'Provide startMinutes/endMinutes and/or toggleCompleted/targetStatusChar.',
      );
    }
    if (hasTimeChange) {
      if (request.startMinutes === undefined || request.endMinutes === undefined) {
        throw new DocWorkspaceValidationError('Both startMinutes and endMinutes are required to update time.');
      }
      if (request.endMinutes <= request.startMinutes) {
        throw new DocWorkspaceValidationError('Block end time must be after start time.');
      }
    }

    const configs = this.readConfigs(vaultId, realPath);

    // Restrict Day Planner block updates to resolved daily notes (never arbitrary vault files).
    const normalizedReqPath = request.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const extractedDate = /\d{4}-\d{2}-\d{2}/.exec(normalizedReqPath)?.[0];
    const candidateDate =
      request.date ?? (extractedDate && isValidIsoDate(extractedDate) ? extractedDate : null);
    if (!candidateDate) {
      throw new DocWorkspaceValidationError(
        `Path "${request.path}" does not resolve to a daily note (provide "date" for non-ISO daily note formats).`,
      );
    }
    const dailyCheck = validateDailyNoteDestination(
      configs.dailyNotes,
      isoDateToLocalDateParts(candidateDate),
      configs.rawDailyFolder,
    );
    if (
      !dailyCheck.ok ||
      dailyCheck.resolved.relPath.toLowerCase() !== normalizedReqPath.toLowerCase()
    ) {
      throw new DocWorkspaceValidationError(
        `Path "${request.path}" does not match the daily note path for ${candidateDate}.`,
      );
    }

    return this.runUnderSyncLock(vaultId, async () => {
      const existing = await this.docWorkspaces.readTextFile(vaultId, request.path);
      if (existing.version !== request.baseVersion) {
        throw new DocVersionConflictError(`Note "${existing.path}" changed since last read.`, {
          currentVersion: existing.version,
          actor: existing.lastActor ?? 'external',
          actorLabel: existing.lastActor ?? 'external',
          changedAt: existing.lastUpdatedAt ?? Math.floor(existing.mtimeMs),
        });
      }

      let nextContent = existing.content;
      try {
        if (hasTimeChange) {
          nextContent = spliceDayPlannerBlockTimeInMarkdown(nextContent, {
            line: request.line,
            startMinutes: request.startMinutes!,
            endMinutes: request.endMinutes!,
            timestampFormat: configs.dayPlanner.timestampFormat,
          }).content;
        }
        if (hasToggle) {
          nextContent = spliceDayPlannerBlockToggleInMarkdown(nextContent, {
            line: request.line,
            ...(request.targetStatusChar !== undefined
              ? { targetStatusChar: request.targetStatusChar }
              : {}),
          }).content;
        }
      } catch (err) {
        throw new DocWorkspaceValidationError(err instanceof Error ? err.message : String(err));
      }

      const saved = await this.docWorkspaces.saveTextFile(
        vaultId,
        existing.path,
        nextContent,
        request.baseVersion,
        'user',
      );

      // Re-parse the edited block to return canonical updated fields.
      const parsed = parseDayPlannerBlocksFromMarkdown(nextContent, {
        date: candidateDate,
        path: existing.path,
        fileVersion: saved.version,
        settings: configs.dayPlanner,
      });
      const updatedBlock = parsed.find((b) => b.line === request.line);
      if (!updatedBlock) {
        // Fallback when plannerHeading differs or file is outside heading scope:
        // re-parse with empty plannerHeading so line metadata is still returned accurately.
        const unscoped = parseDayPlannerBlocksFromMarkdown(nextContent, {
          date: candidateDate,
          path: existing.path,
          fileVersion: saved.version,
          settings: { ...configs.dayPlanner, plannerHeading: '' },
        });
        const fallbackBlock = unscoped.find((b) => b.line === request.line);
        if (!fallbackBlock) {
          throw new DocWorkspaceValidationError(`Updated line ${request.line} is no longer a Day Planner block.`);
        }
        return {
          ok: true,
          path: existing.path,
          version: saved.version,
          line: request.line,
          block: fallbackBlock,
        };
      }

      return {
        ok: true,
        path: existing.path,
        version: saved.version,
        line: request.line,
        block: updatedBlock,
      };
    });
  }
}
