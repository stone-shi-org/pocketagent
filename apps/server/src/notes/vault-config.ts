import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_VAULT_CONFIG_DATA,
  describeRequiredFormatRelease,
  extractSectionFormatStamp,
  FORBIDDEN_VAULT_KNOWLEDGE_SOURCE_SECRET_KEYS,
  isUnsafeConfigKey,
  isValidIconColor,
  MAX_VAULT_CONFIG_BYTES,
  normalizeVaultDashboardsConfig,
  normalizeVaultKnowledgeConfig,
  readerTier,
  spliceVaultConfigJson,
  stampOnWrite,
  stripVaultKnowledgeSourceRuntimeFields,
  VAULT_CONFIG_DIR,
  VAULT_CONFIG_FILE,
  VAULT_CONFIG_FORMAT_ID,
  VAULT_CONFIG_REL_PATH,
  VAULT_CONFIG_SUPPORTED_VERSION,
  VAULT_KNOWLEDGE_MAX_STALE_DAYS,
  VAULT_KNOWLEDGE_MIN_STALE_DAYS,
  VAULT_KNOWLEDGE_SUPPORTED_VERSION,
  VaultKnowledgeCategoryList,
  VaultKnowledgeCollectionRouting,
  VaultKnowledgeFoldersPatch,
  VaultKnowledgeSourceList,
  type PatchVaultConfigRequest,
  type ReaderTier,
  type VaultConfigData,
  type VaultConfigResponse,
  type VaultDashboardsConfig,
  type VaultFolderIconValue,
  type VaultHolidaysConfig,
  type VaultKnowledgeConfig,
  type VaultKnowledgeSource,
  type VaultPinnedDashboard,
} from '@pocketagent/protocol';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import { isContained } from '../workspaces/index.js';
import {
  summarizeSourceSecretStatus,
  type FeedSecretMetadata,
  type NotesFeedSecretStore,
} from './feed-secrets.js';
import type { NotesSyncService } from './sync.js';

/**
 * PA-203 (Notes v2 Foundation): Dedicated API & watcher service for
 * `<vault>/.pocketagent-notes/vault.json`.
 *
 * Security & durability invariants:
 * - Never touches `.obsidian/`.
 * - Never creates `.pocketagent-notes/` or `vault.json` on `GET`.
 * - Reads under `fs.realpathSync` containment with `O_NOFOLLOW` and a 512 KiB cap.
 * - Malformed, oversized, or symlinked files are surfaced with `malformed: true`
 *   and `readOnly: true` and are NEVER overwritten.
 * - Respects two-version format compatibility (`formatVersion` / `minReaderVersion`,
 *   plus optional per-section version stamps): `'refuse'` makes the file or
 *   section read-only; `'notice'` allows keyed splice edits without lowering stamps
 *   and preserves unknown keys byte-for-byte.
 * - Writes atomically under per-vault mutex + `NotesSyncService` write lock and
 *   emits `config_changed` vault SSE events on both in-app PATCHes and external
 *   (git sync / another host) changes.
 */

const MAX_RAW_PREVIEW_CHARS = 64 * 1024;
const RESERVED_ROOT_KEYS = new Set(['formatVersion', 'minReaderVersion']);
const RESERVED_SECTION_VERSION_KEYS = new Set(['formatVersion', 'minReaderVersion', 'v', 'min']);

export type VaultConfigErrorCode =
  | 'bad_request'
  | 'version_conflict'
  | 'config_malformed'
  | 'config_unsupported_version'
  | 'section_unsupported_version'
  | 'too_large'
  | 'forbidden';

export class VaultConfigError extends Error {
  override readonly name = 'VaultConfigError';
  constructor(
    message: string,
    readonly code: VaultConfigErrorCode,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NotesVaultConfigServiceOptions {
  docWorkspaces: DocWorkspaceService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

interface RawReadOutcome {
  exists: boolean;
  version: string | null;
  rawText: string | null;
  fingerprint: string;
  readError: string | null;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedRaw(rawText: string | null): string | null {
  if (rawText === null) return null;
  return rawText.length > MAX_RAW_PREVIEW_CHARS
    ? `${rawText.slice(0, MAX_RAW_PREVIEW_CHARS)}\n… [truncated]`
    : rawText;
}

function sanitizeFolderIcons(raw: unknown): Record<string, VaultFolderIconValue> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, VaultFolderIconValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeConfigKey(k) || !k) continue;
    if (typeof v === 'string' && v.trim().length > 0 && v.length <= 200) {
      out[k] = v;
    } else if (isPlainObject(v)) {
      const iconRaw = v.icon;
      if (typeof iconRaw !== 'string' || iconRaw.trim().length === 0 || iconRaw.length > 200) {
        continue;
      }
      const colorRaw = v.color;
      if (typeof colorRaw === 'string' && colorRaw.trim().length > 0 && isValidIconColor(colorRaw)) {
        out[k] = { icon: iconRaw.trim(), color: colorRaw.trim() };
      } else {
        out[k] = { icon: iconRaw.trim() };
      }
    }
  }
  return out;
}

function sanitizeDashboards(raw: unknown): VaultDashboardsConfig {
  if (Array.isArray(raw)) {
    return normalizeVaultDashboardsConfig(raw).pinned;
  }
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeConfigKey(k) || !k) continue;
    out[k] = v;
  }
  return out;
}

function sanitizeHolidays(raw: unknown): VaultHolidaysConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: VaultHolidaysConfig = {};
  if (Array.isArray(raw.regions)) {
    const cleanRegions = raw.regions
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0 && r.length <= 24)
      .map((r) => r.trim())
      .slice(0, 12);
    if (cleanRegions.length > 0) {
      out.regions = Array.from(new Set(cleanRegions));
    }
  }
  if (typeof raw.includeObservances === 'boolean') {
    out.includeObservances = raw.includeObservances;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeKnowledge(
  raw: unknown,
  secretMetadata?: ReadonlyMap<string, FeedSecretMetadata>,
): VaultKnowledgeConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const normalized = normalizeVaultKnowledgeConfig(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeConfigKey(k) || !k) continue;
    out[k] = v;
  }
  out.formatVersion = normalized.formatVersion;
  out.minReaderVersion = normalized.minReaderVersion;
  out.enabled = normalized.enabled;
  out.folders = normalized.folders;
  out.staleDays = normalized.staleDays;
  out.sources = normalized.sources.map((src) => {
    const clean = stripVaultKnowledgeSourceRuntimeFields(src);
    if (secretMetadata === undefined) return clean;
    const status = summarizeSourceSecretStatus(secretMetadata.get(clean.id), clean.urlOrQuery);
    return {
      ...clean,
      hasAuthToken: status.hasAuthToken,
      ...(status.tokenOriginMismatch ? { tokenOriginMismatch: true } : {}),
    };
  });
  out.categories = normalized.categories;
  out.collectionRouting = normalized.collectionRouting;
  return out as VaultKnowledgeConfig;
}

function validatePatchPayload(patch: PatchVaultConfigRequest['patch']): void {
  for (const [section, entries] of Object.entries(patch)) {
    if (isUnsafeConfigKey(section)) {
      throw new VaultConfigError(`Forbidden config section name "${section}".`, 'bad_request', 400);
    }
    if (RESERVED_ROOT_KEYS.has(section)) {
      throw new VaultConfigError(
        `Cannot directly patch "${section}"; format versions are managed automatically.`,
        'bad_request',
        400,
      );
    }
    for (const [entryKey, entryVal] of Object.entries(entries)) {
      if (isUnsafeConfigKey(entryKey)) {
        throw new VaultConfigError(`Forbidden config key "${entryKey}".`, 'bad_request', 400);
      }
      if (section === 'folderIcons' && entryVal !== null) {
        if (typeof entryVal === 'string') {
          if (entryVal.trim().length === 0 || entryVal.length > 200) {
            throw new VaultConfigError(
              `folderIcons["${entryKey}"] must be a non-empty string (<= 200 chars), { icon, color? }, or null to delete.`,
              'bad_request',
              400,
            );
          }
        } else if (isPlainObject(entryVal)) {
          const allowedKeys = Object.keys(entryVal).every((k) => k === 'icon' || k === 'color');
          const iconVal = entryVal.icon;
          const colorVal = entryVal.color;
          if (
            !allowedKeys ||
            typeof iconVal !== 'string' ||
            iconVal.trim().length === 0 ||
            iconVal.length > 200
          ) {
            throw new VaultConfigError(
              `folderIcons["${entryKey}"] object must have a non-empty string "icon" (<= 200 chars) and optional valid CSS "color".`,
              'bad_request',
              400,
            );
          }
          if (colorVal !== undefined) {
            if (typeof colorVal !== 'string' || !isValidIconColor(colorVal)) {
              throw new VaultConfigError(
                `folderIcons["${entryKey}"].color must be a valid CSS color string.`,
                'bad_request',
                400,
              );
            }
          }
        } else {
          throw new VaultConfigError(
            `folderIcons["${entryKey}"] must be a non-empty string (<= 200 chars), { icon, color? }, or null to delete.`,
            'bad_request',
            400,
          );
        }
      }
      if (section === 'dashboards' && entryVal !== null) {
        if (entryKey === 'landingPage') {
          if (typeof entryVal !== 'boolean') {
            throw new VaultConfigError(
              'dashboards.landingPage must be a boolean or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'pinned') {
          if (!Array.isArray(entryVal) || entryVal.length > 200) {
            throw new VaultConfigError(
              'dashboards.pinned must be an array of { path, icon?, color? } entries (max 200).',
              'bad_request',
              400,
            );
          }
          for (const item of entryVal) {
            if (!isPlainObject(item)) {
              throw new VaultConfigError(
                'Each entry in dashboards.pinned must be an object { path, icon?, color? }.',
                'bad_request',
                400,
              );
            }
            const allowedKeys = Object.keys(item).every(
              (k) => k === 'path' || k === 'icon' || k === 'color',
            );
            const pathVal = item.path;
            const iconVal = item.icon;
            const colorVal = item.color;
            if (
              !allowedKeys ||
              typeof pathVal !== 'string' ||
              pathVal.trim().length === 0 ||
              pathVal.length > 1024
            ) {
              throw new VaultConfigError(
                'Each entry in dashboards.pinned must have a non-empty string "path" (<= 1024 chars) and optional "icon" / "color".',
                'bad_request',
                400,
              );
            }
            if (
              iconVal !== undefined &&
              (typeof iconVal !== 'string' || iconVal.trim().length === 0 || iconVal.length > 200)
            ) {
              throw new VaultConfigError(
                'dashboards.pinned[].icon must be a non-empty string (<= 200 chars).',
                'bad_request',
                400,
              );
            }
            if (colorVal !== undefined && (typeof colorVal !== 'string' || !isValidIconColor(colorVal))) {
              throw new VaultConfigError(
                'dashboards.pinned[].color must be a valid CSS color string.',
                'bad_request',
                400,
              );
            }
          }
        }
      }
      if (section === 'quickTask' && entryVal !== null) {
        if (entryKey === 'destination') {
          if (entryVal !== 'board' && entryVal !== 'daily') {
            throw new VaultConfigError(
              'quickTask.destination must be "board", "daily", or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'boardPath') {
          if (typeof entryVal !== 'string' || entryVal.trim().length === 0 || entryVal.length > 1024) {
            throw new VaultConfigError(
              'quickTask.boardPath must be a non-empty string (<= 1024 chars) or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'boardLane' || entryKey === 'dailyHeading') {
          if (typeof entryVal !== 'string' || entryVal.trim().length === 0 || entryVal.length > 200) {
            throw new VaultConfigError(
              `quickTask.${entryKey} must be a non-empty string (<= 200 chars) or null.`,
              'bad_request',
              400,
            );
          }
        }
      }
      if (section === 'calendar' && entryVal !== null) {
        if (entryKey === 'taskDragDateField') {
          if (entryVal !== 'due' && entryVal !== 'scheduled') {
            throw new VaultConfigError(
              'calendar.taskDragDateField must be "due", "scheduled", or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'dayPlannerEventFormat') {
          if (entryVal !== 'bullet' && entryVal !== 'task') {
            throw new VaultConfigError(
              'calendar.dayPlannerEventFormat must be "bullet", "task", or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'monthlyNote' || entryKey === 'yearlyNote') {
          if (!isPlainObject(entryVal)) {
            throw new VaultConfigError(
              `calendar.${entryKey} must be an object ({ enabled?, format?, folder?, template? }) or null.`,
              'bad_request',
              400,
            );
          }
          if (entryVal.enabled !== undefined && typeof entryVal.enabled !== 'boolean') {
            throw new VaultConfigError(
              `calendar.${entryKey}.enabled must be a boolean.`,
              'bad_request',
              400,
            );
          }
          if (
            entryVal.format !== undefined &&
            (typeof entryVal.format !== 'string' || entryVal.format.length > 120)
          ) {
            throw new VaultConfigError(
              `calendar.${entryKey}.format must be a string (<= 120 chars).`,
              'bad_request',
              400,
            );
          }
          if (
            entryVal.folder !== undefined &&
            (typeof entryVal.folder !== 'string' || entryVal.folder.length > 512)
          ) {
            throw new VaultConfigError(
              `calendar.${entryKey}.folder must be a string (<= 512 chars).`,
              'bad_request',
              400,
            );
          }
          if (
            entryVal.template !== undefined &&
            (typeof entryVal.template !== 'string' || entryVal.template.length > 512)
          ) {
            throw new VaultConfigError(
              `calendar.${entryKey}.template must be a string (<= 512 chars).`,
              'bad_request',
              400,
            );
          }
        }
      }
      if (section === 'holidays' && entryVal !== null) {
        if (entryKey === 'regions') {
          if (
            !Array.isArray(entryVal) ||
            entryVal.length > 12 ||
            entryVal.some((r) => typeof r !== 'string' || r.trim().length === 0 || r.length > 24)
          ) {
            throw new VaultConfigError(
              'holidays.regions must be an array of up to 12 non-empty region strings (<= 24 chars) or null.',
              'bad_request',
              400,
            );
          }
        } else if (entryKey === 'includeObservances') {
          if (typeof entryVal !== 'boolean') {
            throw new VaultConfigError(
              'holidays.includeObservances must be a boolean or null.',
              'bad_request',
              400,
            );
          }
        }
      }
      if (section === 'knowledge') {
        if (RESERVED_SECTION_VERSION_KEYS.has(entryKey)) {
          throw new VaultConfigError(
            `Cannot directly patch "knowledge.${entryKey}"; section format versions are managed automatically.`,
            'bad_request',
            400,
          );
        }
        if (entryVal !== null) {
          if (entryKey === 'enabled') {
            if (typeof entryVal !== 'boolean') {
              throw new VaultConfigError(
                'knowledge.enabled must be a boolean or null.',
                'bad_request',
                400,
              );
            }
          } else if (entryKey === 'staleDays') {
            if (
              typeof entryVal !== 'number' ||
              !Number.isInteger(entryVal) ||
              entryVal < VAULT_KNOWLEDGE_MIN_STALE_DAYS ||
              entryVal > VAULT_KNOWLEDGE_MAX_STALE_DAYS
            ) {
              throw new VaultConfigError(
                `knowledge.staleDays must be an integer between ${VAULT_KNOWLEDGE_MIN_STALE_DAYS} and ${VAULT_KNOWLEDGE_MAX_STALE_DAYS}, or null.`,
                'bad_request',
                400,
              );
            }
          } else if (entryKey === 'folders') {
            const foldersParsed = VaultKnowledgeFoldersPatch.safeParse(entryVal);
            if (!foldersParsed.success) {
              throw new VaultConfigError(
                foldersParsed.error.issues[0]?.message ??
                  'knowledge.folders must contain valid safe relative folder paths.',
                'bad_request',
                400,
              );
            }
          } else if (entryKey === 'sources') {
            if (Array.isArray(entryVal)) {
              for (const item of entryVal) {
                if (isPlainObject(item)) {
                  for (const key of Object.keys(item)) {
                    if (FORBIDDEN_VAULT_KNOWLEDGE_SOURCE_SECRET_KEYS.has(key)) {
                      throw new VaultConfigError(
                        `knowledge.sources must not contain secret field "${key}"; store feed bearer tokens via PUT /api/notes/vaults/:id/feeds/sources/:sourceId/secret.`,
                        'bad_request',
                        400,
                      );
                    }
                  }
                }
              }
            }
            const sourcesParsed = VaultKnowledgeSourceList.safeParse(entryVal);
            if (!sourcesParsed.success) {
              throw new VaultConfigError(
                sourcesParsed.error.issues[0]?.message ??
                  'knowledge.sources must be a valid array of up to 100 knowledge sources.',
                'bad_request',
                400,
              );
            }
          } else if (entryKey === 'categories') {
            const categoriesParsed = VaultKnowledgeCategoryList.safeParse(entryVal);
            if (!categoriesParsed.success) {
              throw new VaultConfigError(
                categoriesParsed.error.issues[0]?.message ??
                  'knowledge.categories must be a valid array of up to 50 unique import categories.',
                'bad_request',
                400,
              );
            }
          } else if (entryKey === 'collectionRouting') {
            const routingParsed = VaultKnowledgeCollectionRouting.safeParse(entryVal);
            if (!routingParsed.success) {
              throw new VaultConfigError(
                routingParsed.error.issues[0]?.message ??
                  'knowledge.collectionRouting must map source IDs to collection/tag -> categoryId|"skip"|"auto".',
                'bad_request',
                400,
              );
            }
          }
        }
      }
    }
  }
}

export class NotesVaultConfigService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private notesSync: NotesSyncService | null = null;
  private feedSecrets: NotesFeedSecretStore | null = null;
  private readonly lastFingerprintByVault = new Map<string, string>();
  private readonly writeLocks = new Map<string, Promise<unknown>>();
  private readonly knowledgeSourcesListeners = new Set<
    (vaultId: string, prevSources: VaultKnowledgeSource[], nextSources: VaultKnowledgeSource[]) => void
  >();
  private readonly unsubscribeCheck: () => void;
  private readonly unsubscribeCreated: () => void;
  private readonly unsubscribeDeleted: () => void;

  constructor(opts: NotesVaultConfigServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.logger = opts.logger;

    // Seed baseline fingerprints for existing notes vaults so the first backstop
    // scan does not fire spurious config_changed events.
    for (const ws of this.docWorkspaces.list('notes')) {
      this.seedBaseline(ws.id);
    }

    this.unsubscribeCreated = this.docWorkspaces.onWorkspaceCreated((ws) => {
      if (ws.kind === 'notes') {
        this.seedBaseline(ws.id);
      }
    });

    this.unsubscribeCheck = this.docWorkspaces.onVaultConfigCheck((workspaceId) => {
      this.checkVaultConfigChanged(workspaceId);
    });

    this.unsubscribeDeleted = this.docWorkspaces.onWorkspaceDeleted((workspaceId) => {
      this.lastFingerprintByVault.delete(workspaceId);
      this.writeLocks.delete(workspaceId);
    });
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  attachFeedSecretStore(feedSecrets: NotesFeedSecretStore): void {
    this.feedSecrets = feedSecrets;
  }

  /**
   * PA-341 rework: Subscribes to `knowledge.sources` edits applied via
   * `patchConfig` so downstream services (such as `NotesImportTriageService`)
   * can reset pagination cursors immediately when a source URL changes.
   */
  onKnowledgeSourcesChanged(
    listener: (
      vaultId: string,
      prevSources: VaultKnowledgeSource[],
      nextSources: VaultKnowledgeSource[],
    ) => void,
  ): () => void {
    this.knowledgeSourcesListeners.add(listener);
    return () => {
      this.knowledgeSourcesListeners.delete(listener);
    };
  }

  close(): void {
    this.unsubscribeCheck();
    this.unsubscribeCreated();
    this.unsubscribeDeleted();
    this.lastFingerprintByVault.clear();
    this.writeLocks.clear();
    this.knowledgeSourcesListeners.clear();
  }

  private requireNotesVaultRealPath(vaultId: string): { vaultId: string; realRoot: string } {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(ws.path);
    } catch {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return { vaultId: ws.id, realRoot };
  }

  private seedBaseline(vaultId: string): void {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') return;
    try {
      const realRoot = fs.realpathSync(ws.path);
      const outcome = this.readRawFile(realRoot);
      this.lastFingerprintByVault.set(vaultId, outcome.fingerprint);
    } catch {
      // Vault root temporarily unavailable.
    }
  }

  /**
   * Reads `.pocketagent-notes/vault.json` strictly under containment with
   * `O_NOFOLLOW` and `MAX_VAULT_CONFIG_BYTES`. Never writes or creates dirs.
   */
  private readRawFile(vaultRealPath: string): RawReadOutcome {
    const configDirPath = path.join(vaultRealPath, VAULT_CONFIG_DIR);
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(configDirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {
          exists: false,
          version: null,
          rawText: null,
          fingerprint: 'missing',
          readError: null,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: `error:dir:${msg}`,
        readError: `Could not inspect ${VAULT_CONFIG_DIR}/: ${msg}`,
      };
    }

    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: 'error:dir_not_dir',
        readError: `${VAULT_CONFIG_DIR} must be a real directory inside the vault (symlinks are refused).`,
      };
    }

    let configDirReal: string;
    try {
      configDirReal = fs.realpathSync(configDirPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: `error:dir_realpath:${msg}`,
        readError: `Could not resolve ${VAULT_CONFIG_DIR}/: ${msg}`,
      };
    }
    if (!isContained(vaultRealPath, configDirReal)) {
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: 'error:dir_escape',
        readError: `${VAULT_CONFIG_DIR} resolves outside the vault root.`,
      };
    }

    const filePath = path.join(configDirReal, VAULT_CONFIG_FILE);
    let fd: number;
    try {
      fd = openNoFollow(filePath, fs.constants.O_RDONLY);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return {
          exists: false,
          version: null,
          rawText: null,
          fingerprint: 'missing',
          readError: null,
        };
      }
      if (code === 'ELOOP') {
        return {
          exists: true,
          version: null,
          rawText: null,
          fingerprint: 'error:symlink',
          readError: `${VAULT_CONFIG_REL_PATH} is a symbolic link and is refused.`,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: `error:open:${code ?? msg}`,
        readError: `Could not open ${VAULT_CONFIG_REL_PATH}: ${msg}`,
      };
    }

    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return {
          exists: true,
          version: null,
          rawText: null,
          fingerprint: 'error:not_file',
          readError: `${VAULT_CONFIG_REL_PATH} must be a regular file.`,
        };
      }
      if (stat.size > MAX_VAULT_CONFIG_BYTES) {
        return {
          exists: true,
          version: null,
          rawText: null,
          fingerprint: `error:too_large:${stat.size}:${Math.floor(stat.mtimeMs)}`,
          readError: `${VAULT_CONFIG_REL_PATH} exceeds maximum size of ${MAX_VAULT_CONFIG_BYTES} bytes (${stat.size} bytes).`,
        };
      }
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      const slice = offset === stat.size ? buf : buf.subarray(0, offset);
      const version = sha256Buffer(slice);
      const rawText = slice.toString('utf8');
      if (!Buffer.from(rawText, 'utf8').equals(slice)) {
        return {
          exists: true,
          version,
          rawText: null,
          fingerprint: `malformed:utf8:${version}`,
          readError: `${VAULT_CONFIG_REL_PATH} is not valid UTF-8 text.`,
        };
      }
      return {
        exists: true,
        version,
        rawText,
        fingerprint: `file:${version}`,
        readError: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exists: true,
        version: null,
        rawText: null,
        fingerprint: `error:read:${msg}`,
        readError: `Could not read ${VAULT_CONFIG_REL_PATH}: ${msg}`,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  private buildResponseFromRaw(vaultId: string, raw: RawReadOutcome): {
    response: VaultConfigResponse;
    existingV: string | null;
    existingMin: string | null;
  } {
    if (!raw.exists) {
      return {
        response: {
          vaultId,
          exists: false,
          version: null,
          tier: 'full',
          sectionTiers: {},
          malformed: false,
          error: null,
          readOnly: false,
          readOnlySections: [],
          requiredFormatVersion: null,
          requiredRelease: null,
          config: {
            ...DEFAULT_VAULT_CONFIG_DATA,
            folderIcons: {},
            dashboards: {},
          },
          raw: null,
        },
        existingV: null,
        existingMin: null,
      };
    }

    if (raw.readError !== null || raw.rawText === null) {
      return {
        response: {
          vaultId,
          exists: true,
          version: raw.version,
          tier: null,
          sectionTiers: {},
          malformed: true,
          error: raw.readError ?? `${VAULT_CONFIG_REL_PATH} could not be read.`,
          readOnly: true,
          readOnlySections: [],
          requiredFormatVersion: null,
          requiredRelease: null,
          config: {
            ...DEFAULT_VAULT_CONFIG_DATA,
            folderIcons: {},
            dashboards: {},
          },
          raw: boundedRaw(raw.rawText),
        },
        existingV: null,
        existingMin: null,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.rawText);
    } catch (err) {
      return {
        response: {
          vaultId,
          exists: true,
          version: raw.version,
          tier: null,
          sectionTiers: {},
          malformed: true,
          error: `Malformed JSON in ${VAULT_CONFIG_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
          readOnly: true,
          readOnlySections: [],
          requiredFormatVersion: null,
          requiredRelease: null,
          config: {
            ...DEFAULT_VAULT_CONFIG_DATA,
            folderIcons: {},
            dashboards: {},
          },
          raw: boundedRaw(raw.rawText),
        },
        existingV: null,
        existingMin: null,
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        response: {
          vaultId,
          exists: true,
          version: raw.version,
          tier: null,
          sectionTiers: {},
          malformed: true,
          error: `${VAULT_CONFIG_REL_PATH} must contain a JSON object at top level.`,
          readOnly: true,
          readOnlySections: [],
          requiredFormatVersion: null,
          requiredRelease: null,
          config: {
            ...DEFAULT_VAULT_CONFIG_DATA,
            folderIcons: {},
            dashboards: {},
          },
          raw: boundedRaw(raw.rawText),
        },
        existingV: null,
        existingMin: null,
      };
    }

    const rawV = parsed.formatVersion;
    const rawMin = parsed.minReaderVersion;
    if (
      (rawV !== undefined && typeof rawV !== 'string') ||
      (rawMin !== undefined && typeof rawMin !== 'string')
    ) {
      return {
        response: {
          vaultId,
          exists: true,
          version: raw.version,
          tier: null,
          sectionTiers: {},
          malformed: true,
          error: `${VAULT_CONFIG_REL_PATH} has non-string formatVersion or minReaderVersion.`,
          readOnly: true,
          readOnlySections: [],
          requiredFormatVersion: null,
          requiredRelease: null,
          config: {
            ...DEFAULT_VAULT_CONFIG_DATA,
            folderIcons: {},
            dashboards: {},
          },
          raw: boundedRaw(raw.rawText),
        },
        existingV: null,
        existingMin: null,
      };
    }

    const vStr = typeof rawV === 'string' ? rawV.trim() : null;
    const minStr = typeof rawMin === 'string' ? rawMin.trim() : null;
    const tier = readerTier(VAULT_CONFIG_SUPPORTED_VERSION, vStr, minStr);

    const sectionTiers: Record<string, ReaderTier> = {};
    const readOnlySections: string[] = [];
    for (const [key, val] of Object.entries(parsed)) {
      if (RESERVED_ROOT_KEYS.has(key) || isUnsafeConfigKey(key)) continue;
      const sectionStamp = extractSectionFormatStamp(val);
      if (sectionStamp) {
        const supportedForSection =
          key === 'knowledge' ? VAULT_KNOWLEDGE_SUPPORTED_VERSION : VAULT_CONFIG_SUPPORTED_VERSION;
        const sTier = readerTier(supportedForSection, sectionStamp.v, sectionStamp.min);
        sectionTiers[key] = sTier;
        if (sTier === 'refuse') {
          readOnlySections.push(key);
        }
      }
    }
    readOnlySections.sort();

    // Preserve all unknown top-level keys alongside normalized initial sections.
    const cleanHolidays = sanitizeHolidays(parsed.holidays);
    const secretMetadata = this.feedSecrets?.listSecretMetadata(vaultId);
    const cleanKnowledge = sanitizeKnowledge(parsed.knowledge, secretMetadata);
    const config: VaultConfigData = {
      ...parsed,
      formatVersion: vStr ?? VAULT_CONFIG_SUPPORTED_VERSION,
      minReaderVersion: minStr ?? '1.0',
      folderIcons: sanitizeFolderIcons(parsed.folderIcons),
      dashboards: sanitizeDashboards(parsed.dashboards),
    };
    if (cleanHolidays) {
      config.holidays = cleanHolidays;
    } else {
      delete config.holidays;
    }
    if (cleanKnowledge) {
      config.knowledge = cleanKnowledge;
    } else {
      delete config.knowledge;
    }

    const readOnly = tier === 'refuse';
    const requiredFormatVersion = readOnly ? (minStr ?? vStr ?? 'unknown') : null;
    const requiredRelease =
      requiredFormatVersion !== null
        ? describeRequiredFormatRelease(VAULT_CONFIG_FORMAT_ID, requiredFormatVersion).appRelease
        : null;

    return {
      response: {
        vaultId,
        exists: true,
        version: raw.version,
        tier,
        sectionTiers,
        malformed: false,
        error: null,
        readOnly,
        readOnlySections,
        requiredFormatVersion,
        requiredRelease,
        config,
        raw: readOnly ? boundedRaw(raw.rawText) : null,
      },
      existingV: vStr,
      existingMin: minStr,
    };
  }

  getConfig(vaultId: string): VaultConfigResponse {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const raw = this.readRawFile(realRoot);
    if (!this.lastFingerprintByVault.has(vaultId)) {
      this.lastFingerprintByVault.set(vaultId, raw.fingerprint);
    }
    return this.buildResponseFromRaw(vaultId, raw).response;
  }

  /**
   * PA-327: Returns true only when `.pocketagent-notes/vault.json` exists, is
   * valid JSON, and explicitly contains `knowledge.<key>` on disk. Lets
   * idempotent scaffolding distinguish an unset `sources` key from a user who
   * intentionally cleared `sources` to `[]`.
   */
  hasKnowledgeSectionKey(vaultId: string, key: string): boolean {
    if (isUnsafeConfigKey(key) || !key) return false;
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const raw = this.readRawFile(realRoot);
    if (!raw.exists || raw.readError !== null || raw.rawText === null) return false;
    try {
      const parsed: unknown = JSON.parse(raw.rawText);
      if (!isPlainObject(parsed) || !isPlainObject(parsed.knowledge)) return false;
      return Object.prototype.hasOwnProperty.call(parsed.knowledge, key);
    } catch {
      return false;
    }
  }

  private async runWithVaultMutex<T>(
    vaultId: string,
    fn: () => Promise<T>,
    opts?: { skipSyncLock?: boolean },
  ): Promise<T> {
    const prev = this.writeLocks.get(vaultId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.writeLocks.set(vaultId, tail);
    await prev.catch(() => undefined);
    try {
      if (this.notesSync && !opts?.skipSyncLock) {
        return await this.notesSync.withVaultWriteLock(vaultId, fn);
      }
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(vaultId) === tail) {
        this.writeLocks.delete(vaultId);
      }
    }
  }

  async patchConfig(
    vaultId: string,
    request: PatchVaultConfigRequest,
    internalOpts?: {
      skipSyncLock?: boolean;
      changeId?: string;
      changeSummary?: string;
    },
  ): Promise<VaultConfigResponse> {
    validatePatchPayload(request.patch);
    this.requireNotesVaultRealPath(vaultId);

    return this.runWithVaultMutex(
      vaultId,
      async () => {
      const { realRoot } = this.requireNotesVaultRealPath(vaultId);
      const raw = this.readRawFile(realRoot);
      const { response: current, existingV, existingMin } = this.buildResponseFromRaw(vaultId, raw);

      if (current.malformed) {
        throw new VaultConfigError(
          `Cannot modify ${VAULT_CONFIG_REL_PATH}: file is malformed and treated as read-only (${current.error ?? 'invalid JSON'}).`,
          'config_malformed',
          409,
          { currentVersion: current.version },
        );
      }

      if (current.readOnly || current.tier === 'refuse') {
        const reqVer = current.requiredFormatVersion ?? 'newer';
        const relText = current.requiredRelease ? `, release ${current.requiredRelease}` : '';
        throw new VaultConfigError(
          `Cannot modify ${VAULT_CONFIG_REL_PATH}: requires a newer PocketAgent (format ${reqVer}${relText}).`,
          'config_unsupported_version',
          409,
          {
            currentVersion: current.version,
            requiredFormatVersion: current.requiredFormatVersion,
            requiredRelease: current.requiredRelease,
          },
        );
      }

      if (current.version !== request.baseVersion) {
        throw new VaultConfigError(
          `Vault config changed since last read (expected baseVersion=${String(request.baseVersion)}, current=${String(current.version)}).`,
          'version_conflict',
          409,
          {
            conflict: {
              currentVersion: current.version,
            },
          },
        );
      }

      for (const section of Object.keys(request.patch)) {
        if (current.readOnlySections.includes(section)) {
          throw new VaultConfigError(
            `Config section "${section}" requires a newer PocketAgent and is read-only.`,
            'section_unsupported_version',
            409,
            { section },
          );
        }
      }

      const nextStamp = stampOnWrite({
        existingV,
        existingMin,
        writerVersion: VAULT_CONFIG_SUPPORTED_VERSION,
        requiredMin: request.requiredMinReaderVersion ?? '1.0',
      });

      let effectiveSectionPatches: Record<string, Record<string, unknown>> = request.patch;
      if (request.patch.knowledge && Object.keys(request.patch.knowledge).length > 0) {
        let existingKnowledgeRaw: unknown = undefined;
        if (raw.rawText !== null) {
          try {
            const parsedTop = JSON.parse(raw.rawText) as Record<string, unknown>;
            existingKnowledgeRaw = parsedTop.knowledge;
          } catch {
            // Already validated above; unreachable.
          }
        }
        const existingKnowledgeStamp = extractSectionFormatStamp(existingKnowledgeRaw);
        const nextKnowledgeStamp = stampOnWrite({
          existingV: existingKnowledgeStamp?.v,
          existingMin: existingKnowledgeStamp?.min,
          writerVersion: VAULT_KNOWLEDGE_SUPPORTED_VERSION,
          requiredMin: '1.0',
        });
        const nextKnowledgeEntries: Record<string, unknown> = {
          formatVersion: nextKnowledgeStamp.v,
          minReaderVersion: nextKnowledgeStamp.min,
        };
        for (const [k, v] of Object.entries(request.patch.knowledge)) {
          if (k === 'sources' && v !== null) {
            nextKnowledgeEntries[k] = VaultKnowledgeSourceList.parse(v).map(
              stripVaultKnowledgeSourceRuntimeFields,
            );
          } else if (k === 'folders' && v !== null) {
            nextKnowledgeEntries[k] = VaultKnowledgeFoldersPatch.parse(v);
          } else if (k === 'categories' && v !== null) {
            nextKnowledgeEntries[k] = VaultKnowledgeCategoryList.parse(v);
          } else if (k === 'collectionRouting' && v !== null) {
            nextKnowledgeEntries[k] = VaultKnowledgeCollectionRouting.parse(v);
          } else {
            nextKnowledgeEntries[k] = v;
          }
        }
        effectiveSectionPatches = {
          ...request.patch,
          knowledge: nextKnowledgeEntries,
        };
      }

      const nextText = spliceVaultConfigJson(raw.rawText, {
        sectionPatches: effectiveSectionPatches,
        formatVersion: nextStamp.v,
        minReaderVersion: nextStamp.min,
      });

      const nextBytes = Buffer.from(nextText, 'utf8');
      if (nextBytes.byteLength > MAX_VAULT_CONFIG_BYTES) {
        throw new VaultConfigError(
          `${VAULT_CONFIG_REL_PATH} would exceed maximum size of ${MAX_VAULT_CONFIG_BYTES} bytes.`,
          'too_large',
          413,
        );
      }

      if (raw.rawText !== null && nextText === raw.rawText) {
        return { ...current, unchanged: true };
      }

      const configDirPath = path.join(realRoot, VAULT_CONFIG_DIR);
      if (!fs.existsSync(configDirPath)) {
        fs.mkdirSync(configDirPath, { mode: 0o755 });
      }
      const dirStat = fs.lstatSync(configDirPath);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new VaultConfigError(
          `${VAULT_CONFIG_DIR} must be a real directory inside the vault.`,
          'forbidden',
          403,
        );
      }
      const configDirReal = fs.realpathSync(configDirPath);
      if (!isContained(realRoot, configDirReal)) {
        throw new VaultConfigError(
          `${VAULT_CONFIG_DIR} resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }

      const targetPath = path.join(configDirReal, VAULT_CONFIG_FILE);
      try {
        const existingTargetStat = fs.lstatSync(targetPath);
        if (existingTargetStat.isSymbolicLink()) {
          throw new VaultConfigError(
            `${VAULT_CONFIG_REL_PATH} is a symbolic link and cannot be overwritten.`,
            'forbidden',
            403,
          );
        }
      } catch (err) {
        if (err instanceof VaultConfigError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      const tmpName = `.vault.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      const tmpPath = path.join(configDirReal, tmpName);
      let tmpFd: number | null = null;
      try {
        tmpFd = openNoFollow(
          tmpPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o644,
        );
        fs.writeFileSync(tmpFd, nextBytes);
        fs.fsyncSync(tmpFd);
        fs.closeSync(tmpFd);
        tmpFd = null;
        fs.renameSync(tmpPath, targetPath);
      } catch (err) {
        if (tmpFd !== null) {
          try {
            fs.closeSync(tmpFd);
          } catch {
            // ignore
          }
        }
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }

      const afterRaw = this.readRawFile(realRoot);
      if (internalOpts?.changeId) {
        const prevBytes = raw.rawText !== null ? Buffer.from(raw.rawText, 'utf8') : null;
        this.docWorkspaces.recordVaultConfigChangeVersion(vaultId, {
          prevBytes,
          nextBytes,
          changeId: internalOpts.changeId,
          summary: internalOpts.changeSummary ?? 'Updated vault.json folderIcons',
        });
      }
      this.lastFingerprintByVault.set(vaultId, afterRaw.fingerprint);
      this.docWorkspaces.syncVaultConfigWatcher(vaultId);
      this.docWorkspaces.publishWorkspaceEvent(vaultId, {
        type: 'config_changed',
        vaultId,
        version: afterRaw.version,
        changedAt: Date.now(),
      });

      const afterResponse = this.buildResponseFromRaw(vaultId, afterRaw).response;

      if (
        request.patch.knowledge &&
        Object.prototype.hasOwnProperty.call(request.patch.knowledge, 'sources') &&
        this.knowledgeSourcesListeners.size > 0
      ) {
        const prevSources = normalizeVaultKnowledgeConfig(current.config.knowledge).sources;
        const nextSources = normalizeVaultKnowledgeConfig(afterResponse.config.knowledge).sources;
        for (const listener of this.knowledgeSourcesListeners) {
          try {
            listener(vaultId, prevSources, nextSources);
          } catch (err) {
            this.logger?.warn(
              { vaultId, err: err instanceof Error ? err.message : String(err) },
              'knowledge sources change listener failed',
            );
          }
        }
      }

      return afterResponse;
    }, { skipSyncLock: internalOpts?.skipSyncLock });
  }

  /**
   * PA-205: Updates `vault.json` `folderIcons` keys matching `fromPath` or
   * nested under `${fromPath}/` when a file or folder is renamed/moved.
   * Participates in the caller's PA-193 `changeId` so one undo reverts both the
   * file/folder rename and the `vault.json` edit, and returns `true` when
   * `vault.json` was modified so the caller stages it in the same git commit.
   */
  async applyFolderIconsRename(
    vaultId: string,
    fromPath: string,
    toPath: string,
    opts?: { changeId?: string; skipSyncLock?: boolean },
  ): Promise<boolean> {
    const normFrom = fromPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const normTo = toPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normFrom || !normTo || normFrom === normTo) return false;

    const current = this.getConfig(vaultId);
    if (
      !current.exists ||
      current.malformed ||
      current.readOnly ||
      current.readOnlySections.includes('folderIcons')
    ) {
      return false;
    }

    const prefix = `${normFrom}/`;
    const patchEntries: Record<string, VaultFolderIconValue | null> = {};
    let changed = false;
    for (const [key, val] of Object.entries(current.config.folderIcons)) {
      if (key === normFrom) {
        patchEntries[key] = null;
        patchEntries[normTo] = val;
        changed = true;
      } else if (key.startsWith(prefix)) {
        const nextKey = `${normTo}/${key.slice(prefix.length)}`;
        patchEntries[key] = null;
        patchEntries[nextKey] = val;
        changed = true;
      }
    }
    if (!changed) return false;

    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch: { folderIcons: patchEntries },
      },
      {
        skipSyncLock: opts?.skipSyncLock,
        changeId: opts?.changeId,
        changeSummary: `Updated folderIcons for rename ${normFrom} → ${normTo}`,
      },
    );
    return !res.unchanged;
  }

  /**
   * PA-211: Updates `vault.json` `dashboards.pinned` entries matching `fromPath`
   * or nested under `${fromPath}/` when a pinned dashboard note or parent folder
   * is renamed/moved. Participates in the caller's PA-193 `changeId` batch so
   * one undo reverts both the rename and `vault.json`.
   */
  async applyDashboardsRename(
    vaultId: string,
    fromPath: string,
    toPath: string,
    opts?: { changeId?: string; skipSyncLock?: boolean },
  ): Promise<boolean> {
    const normFrom = fromPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const normTo = toPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normFrom || !normTo || normFrom === normTo) return false;

    const current = this.getConfig(vaultId);
    if (
      !current.exists ||
      current.malformed ||
      current.readOnly ||
      current.readOnlySections.includes('dashboards')
    ) {
      return false;
    }

    const normalized = normalizeVaultDashboardsConfig(current.config.dashboards);
    if (normalized.pinned.length === 0) return false;

    const prefix = `${normFrom}/`;
    let changed = false;
    const nextPinned: VaultPinnedDashboard[] = normalized.pinned.map((entry) => {
      if (entry.path === normFrom) {
        changed = true;
        return { ...entry, path: normTo };
      }
      if (entry.path.startsWith(prefix)) {
        changed = true;
        return { ...entry, path: `${normTo}/${entry.path.slice(prefix.length)}` };
      }
      return entry;
    });
    if (!changed) return false;

    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch: {
          dashboards: {
            pinned: nextPinned,
          },
        },
      },
      {
        skipSyncLock: opts?.skipSyncLock,
        changeId: opts?.changeId,
        changeSummary: `Updated pinned dashboards for rename ${normFrom} → ${normTo}`,
      },
    );
    return !res.unchanged;
  }

  /**
   * PA-205: Removes `vault.json` `folderIcons` entries matching `relPath` or
   * nested under `${relPath}/` when a file or folder is deleted. Never creates
   * `vault.json` if absent and skips read-only/malformed configs cleanly.
   */
  async removeFolderIconsForPath(
    vaultId: string,
    relPath: string,
    opts?: { skipSyncLock?: boolean },
  ): Promise<boolean> {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!norm) return false;

    const current = this.getConfig(vaultId);
    if (
      !current.exists ||
      current.malformed ||
      current.readOnly ||
      current.readOnlySections.includes('folderIcons')
    ) {
      return false;
    }

    const prefix = `${norm}/`;
    const patchEntries: Record<string, null> = {};
    let matched = false;
    for (const key of Object.keys(current.config.folderIcons)) {
      if (key === norm || key.startsWith(prefix)) {
        patchEntries[key] = null;
        matched = true;
      }
    }
    if (!matched) return false;

    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch: { folderIcons: patchEntries },
      },
      { skipSyncLock: opts?.skipSyncLock },
    );
    return !res.unchanged;
  }

  /**
   * PA-211: Removes `vault.json` `dashboards.pinned` entries matching `relPath`
   * or nested under `${relPath}/` when a dashboard note or parent folder is
   * deleted, and clears `landingPage` if it pointed at a removed path. Never
   * creates `vault.json` if absent and skips malformed/read-only configs cleanly.
   */
  async removeDashboardsForPath(
    vaultId: string,
    relPath: string,
    opts?: { skipSyncLock?: boolean },
  ): Promise<boolean> {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!norm) return false;

    const current = this.getConfig(vaultId);
    if (
      !current.exists ||
      current.malformed ||
      current.readOnly ||
      current.readOnlySections.includes('dashboards')
    ) {
      return false;
    }

    const dashboardsPatch = this.computeDashboardsDeletePatch(current.config.dashboards, norm);
    if (!dashboardsPatch) return false;

    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch: { dashboards: dashboardsPatch },
      },
      { skipSyncLock: opts?.skipSyncLock },
    );
    return !res.unchanged;
  }

  /**
   * PA-211: Updates both `folderIcons` and `dashboards.pinned` in a single
   * atomic `vault.json` write when a file or folder is renamed/moved. Respects
   * per-section read-only tiers (leaving refused sections untouched byte-for-byte),
   * never creates `vault.json` when absent, and participates in `opts.changeId`
   * when provided so one undo reverts both the rename and `vault.json`.
   */
  async applyPathRename(
    vaultId: string,
    fromPath: string,
    toPath: string,
    opts?: { changeId?: string; skipSyncLock?: boolean },
  ): Promise<boolean> {
    const normFrom = fromPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const normTo = toPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normFrom || !normTo || normFrom === normTo) return false;

    const current = this.getConfig(vaultId);
    if (!current.exists || current.malformed || current.readOnly) {
      return false;
    }

    const patch: Record<string, Record<string, unknown>> = {};
    const prefix = `${normFrom}/`;

    if (!current.readOnlySections.includes('folderIcons')) {
      const folderEntries: Record<string, VaultFolderIconValue | null> = {};
      let folderChanged = false;
      for (const [key, val] of Object.entries(current.config.folderIcons)) {
        if (key === normFrom) {
          folderEntries[key] = null;
          folderEntries[normTo] = val;
          folderChanged = true;
        } else if (key.startsWith(prefix)) {
          const nextKey = `${normTo}/${key.slice(prefix.length)}`;
          folderEntries[key] = null;
          folderEntries[nextKey] = val;
          folderChanged = true;
        }
      }
      if (folderChanged) {
        patch.folderIcons = folderEntries;
      }
    }

    if (!current.readOnlySections.includes('dashboards')) {
      const normalized = normalizeVaultDashboardsConfig(current.config.dashboards);
      if (normalized.pinned.length > 0) {
        let dashChanged = false;
        const nextPinned: VaultPinnedDashboard[] = normalized.pinned.map((entry) => {
          if (entry.path === normFrom) {
            dashChanged = true;
            return { ...entry, path: normTo };
          }
          if (entry.path.startsWith(prefix)) {
            dashChanged = true;
            return { ...entry, path: `${normTo}/${entry.path.slice(prefix.length)}` };
          }
          return entry;
        });
        if (dashChanged) {
          patch.dashboards = {
            pinned: nextPinned,
          };
        }
      }
    }

    if (Object.keys(patch).length === 0) return false;

    const sectionsLabel = Object.keys(patch).join(' & ');
    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch,
      },
      {
        skipSyncLock: opts?.skipSyncLock,
        changeId: opts?.changeId,
        changeSummary: `Updated ${sectionsLabel} for rename ${normFrom} → ${normTo}`,
      },
    );
    return !res.unchanged;
  }

  /**
   * PA-211: Prunes both `folderIcons` and `dashboards.pinned` (clearing
   * `landingPage` if it pointed at a removed path) in a single atomic
   * `vault.json` write when a file or folder is deleted. Never creates
   * `vault.json` if absent and skips malformed/read-only configs/sections.
   */
  async removePathEntries(
    vaultId: string,
    relPath: string,
    opts?: { skipSyncLock?: boolean },
  ): Promise<boolean> {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!norm) return false;

    const current = this.getConfig(vaultId);
    if (!current.exists || current.malformed || current.readOnly) {
      return false;
    }

    const patch: Record<string, Record<string, unknown>> = {};
    const prefix = `${norm}/`;

    if (!current.readOnlySections.includes('folderIcons')) {
      const folderEntries: Record<string, null> = {};
      let folderMatched = false;
      for (const key of Object.keys(current.config.folderIcons)) {
        if (key === norm || key.startsWith(prefix)) {
          folderEntries[key] = null;
          folderMatched = true;
        }
      }
      if (folderMatched) {
        patch.folderIcons = folderEntries;
      }
    }

    if (!current.readOnlySections.includes('dashboards')) {
      const dashboardsPatch = this.computeDashboardsDeletePatch(current.config.dashboards, norm);
      if (dashboardsPatch) {
        patch.dashboards = dashboardsPatch;
      }
    }

    if (Object.keys(patch).length === 0) return false;

    const res = await this.patchConfig(
      vaultId,
      {
        baseVersion: current.version,
        patch,
      },
      { skipSyncLock: opts?.skipSyncLock },
    );
    return !res.unchanged;
  }

  private computeDashboardsDeletePatch(
    rawDashboards: VaultDashboardsConfig,
    normRelPath: string,
  ): Record<string, unknown> | null {
    const normalized = normalizeVaultDashboardsConfig(rawDashboards);
    if (normalized.pinned.length === 0) return null;

    const prefix = `${normRelPath}/`;
    const matchesDeleted = (p: string): boolean => p === normRelPath || p.startsWith(prefix);
    const nextPinned = normalized.pinned.filter((entry) => !matchesDeleted(entry.path));
    if (nextPinned.length === normalized.pinned.length) return null;

    const landingTargetRemoved =
      normalized.landingPage &&
      normalized.pinned[0] !== undefined &&
      matchesDeleted(normalized.pinned[0].path);

    const patch: Record<string, unknown> = { pinned: nextPinned };
    if (landingTargetRemoved || (normalized.landingPage && nextPinned.length === 0)) {
      patch.landingPage = false;
    }
    return patch;
  }

  /**
   * Checks whether `.pocketagent-notes/vault.json` changed on disk since our last
   * observation (e.g. from `git pull`, external edit, or another host) and emits
   * a `config_changed` vault SSE event if so.
   */
  checkVaultConfigChanged(vaultId: string): boolean {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') return false;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(ws.path);
    } catch {
      return false;
    }

    const raw = this.readRawFile(realRoot);
    const prev = this.lastFingerprintByVault.get(vaultId);
    this.lastFingerprintByVault.set(vaultId, raw.fingerprint);

    if (prev === undefined) {
      // First observation of a newly created/registered vault. If the file already
      // exists right when registered, notify only on subsequent changes.
      return false;
    }
    if (prev === raw.fingerprint) {
      return false;
    }

    this.docWorkspaces.publishWorkspaceEvent(vaultId, {
      type: 'config_changed',
      vaultId,
      version: raw.version,
      changedAt: Date.now(),
    });
    return true;
  }
}
