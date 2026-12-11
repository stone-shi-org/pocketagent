import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { openNoFollow } from '../fs-safe.js';
import {
  BUNDLED_ICON_PREFIX_MAP,
  createIconPackPrefix,
  CUSTOM_ICON_NAME_RE,
  CUSTOM_ICON_PREFIX,
  customIconNameFromId,
  DEFAULT_ICON_COLOR_FRONTMATTER_FIELD,
  DEFAULT_ICON_FRONTMATTER_FIELD,
  DEFAULT_ICONIZE_ICON_PACKS_PATH,
  getNormalizedIconName,
  isCustomIconId,
  isEmojiIcon,
  MAX_CUSTOM_ICON_SVG_BYTES,
  MAX_ICONIZE_DATA_BYTES,
  MAX_ICONIZE_PACK_SVG_BYTES,
  MAX_ICONIZE_PACK_ZIP_BYTES,
  normalizeIconColor,
  normalizeVaultFolderIconValue,
  sanitizeIconSvg,
  spliceFrontmatterIcon,
  splitIconizeName,
  svgToDataUrl,
  VAULT_CONFIG_DIR,
  VAULT_CUSTOM_ICONS_DIR,
  type ResolvedVaultIcon,
  type SetNoteFileIconRequest,
  type SetNoteFileIconResponse,
  type UploadCustomIconRequest,
  type UploadCustomIconResponse,
  type VaultCustomIconSummary,
  type VaultIconCatalogItem,
  type VaultIconCatalogResponse,
  type VaultIconPackSummary,
  type VaultIconsResponse,
  type VaultIconSvgBatchResponse,
} from '@pocketagent/protocol';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { isContained } from '../workspaces/index.js';
import { isMarkdownPath } from './link-parser.js';
import type { NotesLinkIndexService } from './link-index.js';
import type { NotesSyncService } from './sync.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-205 (Notes v2 3): Iconize v2.14.7 compatible folder & file icons service.
 *
 * Security & compatibility invariants:
 * - `.obsidian/` is strictly read-only: every read uses `fs.realpathSync`,
 *   `isContained(vaultRealPath, ...)`, `O_RDONLY | O_NOFOLLOW`, and explicit
 *   size caps. Nothing in this module ever creates or writes under `.obsidian/`.
 * - Every SVG read from Iconize packs or `.pocketagent-notes/icons/` is passed
 *   through `sanitizeIconSvg` before leaving the server.
 * - Missing icon packs never error; unresolved pack icons return `kind: 'missing'`
 *   so the UI renders a generic fallback icon gracefully.
 */

const MAX_PACK_ICONS_PER_PACK = 20_000;
const MAX_ZIP_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_PRELOAD_SVGS = 120;
const MAX_PRELOAD_SVG_TOTAL_BYTES = 512 * 1024;
const MAX_CUSTOM_ICONS_PER_VAULT = 500;
const MAX_ICONIZE_RULES = 200;
const MAX_RULE_PATTERN_CHARS = 120;

export type NotesIconErrorCode = 'bad_request' | 'not_found' | 'too_large' | 'forbidden';

export class NotesIconError extends Error {
  override readonly name = 'NotesIconError';
  constructor(
    message: string,
    readonly code: NotesIconErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface IconizeRule {
  rule: string;
  icon: string;
  order: number;
  color: string | null;
  useFilePath: boolean;
  forTarget: 'everything' | 'files' | 'folders';
}

export interface ParsedIconizeConfig {
  exists: boolean;
  iconPacksPath: string;
  globalColor: string | null;
  iconInFrontmatterEnabled: boolean;
  iconFrontmatterField: string;
  iconColorFrontmatterField: string;
  lucideIconPackType: 'none' | 'custom' | 'native';
  recentlyUsedIcons: string[];
  entries: Map<string, { icon: string; color: string | null }>;
  rules: IconizeRule[];
}

interface PackIconLocation {
  iconId: string;
  name: string;
  pack: string;
  /** Disk path when extracted/custom directory SVG, or `null` when inside a `.zip`. */
  filePath: string | null;
  /** Zip path + internal entry key when served from a downloaded `.zip` pack. */
  zipPath: string | null;
  zipEntry: string | null;
}

interface LoadedPackIndex {
  fingerprint: string;
  packs: VaultIconPackSummary[];
  /** Lowercased iconId -> location (matches Iconize's case-insensitive lookup). */
  byLowerIconId: Map<string, PackIconLocation>;
  /** Exact prefix -> pack name list. */
  byPrefixLower: Map<string, string[]>;
  /** Ordered catalog items across all packs for picker search. */
  allItems: VaultIconCatalogItem[];
}

interface SanitizedSvgResult {
  svg: string;
  dataUrl: string;
  isMulticolor: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Safely reads a regular file under `vaultRealPath` using `O_RDONLY | O_NOFOLLOW`,
 * verifying every ancestor directory stays contained inside `vaultRealPath` and
 * enforcing `maxBytes`. Strictly read-only.
 */
function readContainedFileNoFollow(
  vaultRealPath: string,
  absFilePath: string,
  maxBytes: number,
): Buffer | null {
  const parentDir = path.dirname(absFilePath);
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(parentDir);
  } catch {
    return null;
  }
  if (!isContained(vaultRealPath, parentReal)) return null;

  const targetPath = path.join(parentReal, path.basename(absFilePath));
  let fd: number;
  try {
    fd = openNoFollow(targetPath, fs.constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === stat.size ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolves a relative directory inside `vaultRealPath` without traversing symlinks
 * or escaping containment. Unlike general workspace paths, this allows `.obsidian`
 * because Iconize's config and icon packs live under `.obsidian/` (read-only).
 */
function resolveSafeVaultSubdirReadOnly(vaultRealPath: string, relDir: string): string | null {
  const cleaned = relDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  let cur = vaultRealPath;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === '.worktrees') return null;
    const next = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch {
      return null;
    }
    // Node/libuv `lstatSync` reports both Windows symlinks and NTFS junctions
    // (`IO_REPARSE_TAG_MOUNT_POINT`) as `isSymbolicLink() === true`.
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    cur = next;
  }
  let real: string;
  try {
    real = fs.realpathSync(cur);
  } catch {
    return null;
  }
  if (!isContained(vaultRealPath, real)) return null;
  return real;
}

function normalizeIconPacksPath(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ICONIZE_ICON_PACKS_PATH;
  let cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return DEFAULT_ICONIZE_ICON_PACKS_PATH;
  // Legacy Iconize <1.2.2 default mapped identically to Iconize v2.14.7 `setPath`.
  if (cleaned === 'plugins/obsidian-icon-folder/icons') {
    cleaned = '.obsidian/plugins/obsidian-icon-folder/icons';
  }
  return cleaned;
}

function normalizeFrontmatterFieldName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Reads `.obsidian/plugins/obsidian-icon-folder/data.json` strictly read-only
 * following PA-188 `.obsidian` read rules.
 */
export function readIconizeConfig(vaultRealPath: string): ParsedIconizeConfig {
  const empty: ParsedIconizeConfig = {
    exists: false,
    iconPacksPath: DEFAULT_ICONIZE_ICON_PACKS_PATH,
    globalColor: null,
    iconInFrontmatterEnabled: false,
    iconFrontmatterField: DEFAULT_ICON_FRONTMATTER_FIELD,
    iconColorFrontmatterField: DEFAULT_ICON_COLOR_FRONTMATTER_FIELD,
    lucideIconPackType: 'native',
    recentlyUsedIcons: [],
    entries: new Map(),
    rules: [],
  };

  const pluginDir = resolveSafeVaultSubdirReadOnly(vaultRealPath, '.obsidian/plugins/obsidian-icon-folder');
  if (!pluginDir) return empty;

  const buf = readContainedFileNoFollow(vaultRealPath, path.join(pluginDir, 'data.json'), MAX_ICONIZE_DATA_BYTES);
  if (!buf) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return empty;
  }
  if (!isPlainObject(parsed)) return empty;

  const settings = isPlainObject(parsed.settings) ? parsed.settings : {};
  const iconPacksPath = normalizeIconPacksPath(settings.iconPacksPath);
  const globalColor = normalizeIconColor(settings.iconColor);
  const iconInFrontmatterEnabled = settings.iconInFrontmatterEnabled === true;
  const iconFrontmatterField = normalizeFrontmatterFieldName(
    settings.iconInFrontmatterFieldName,
    DEFAULT_ICON_FRONTMATTER_FIELD,
  );
  const iconColorFrontmatterField = normalizeFrontmatterFieldName(
    settings.iconColorInFrontmatterFieldName,
    DEFAULT_ICON_COLOR_FRONTMATTER_FIELD,
  );
  const rawLucideType = settings.lucideIconPackType;
  const lucideIconPackType: 'none' | 'custom' | 'native' =
    rawLucideType === 'none' || rawLucideType === 'custom' || rawLucideType === 'native'
      ? rawLucideType
      : 'native';

  const recentlyUsedIcons: string[] = [];
  if (Array.isArray(settings.recentlyUsedIcons)) {
    for (const item of settings.recentlyUsedIcons) {
      if (typeof item === 'string' && item.trim().length > 0 && item.length <= 200) {
        recentlyUsedIcons.push(item.trim());
        if (recentlyUsedIcons.length >= 50) break;
      }
    }
  }

  const rules: IconizeRule[] = [];
  if (Array.isArray(settings.rules)) {
    for (const rawRule of settings.rules) {
      if (rules.length >= MAX_ICONIZE_RULES) break;
      if (!isPlainObject(rawRule)) continue;
      const rule = typeof rawRule.rule === 'string' ? rawRule.rule.trim() : '';
      const icon = typeof rawRule.icon === 'string' ? rawRule.icon.trim() : '';
      if (!rule || rule.length > MAX_RULE_PATTERN_CHARS || !icon || icon.length > 200) continue;
      const order = typeof rawRule.order === 'number' && Number.isFinite(rawRule.order) ? rawRule.order : 0;
      const color = normalizeIconColor(rawRule.color);
      const useFilePath = rawRule.useFilePath === true;
      const forTarget: 'everything' | 'files' | 'folders' =
        rawRule.for === 'files' || rawRule.for === 'folders' ? rawRule.for : 'everything';
      rules.push({ rule, icon, order, color, useFilePath, forTarget });
    }
    rules.sort((a, b) => a.order - b.order);
  }

  const entries = new Map<string, { icon: string; color: string | null }>();
  for (const [rawKey, rawVal] of Object.entries(parsed)) {
    if (rawKey === 'settings') continue;
    const key = rawKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!key || key.includes('\0')) continue;
    if (typeof rawVal === 'string') {
      const icon = rawVal.trim();
      if (icon.length > 0 && icon.length <= 200) {
        entries.set(key, { icon, color: null });
      }
    } else if (isPlainObject(rawVal)) {
      const rawIconName = rawVal.iconName;
      if (typeof rawIconName === 'string' && rawIconName.trim().length > 0 && rawIconName.length <= 200) {
        const color = normalizeIconColor(rawVal.iconColor);
        entries.set(key, { icon: rawIconName.trim(), color });
      }
    }
  }

  return {
    exists: true,
    iconPacksPath,
    globalColor,
    iconInFrontmatterEnabled,
    iconFrontmatterField,
    iconColorFrontmatterField,
    lucideIconPackType,
    recentlyUsedIcons,
    entries,
    rules,
  };
}

/**
 * Matches Iconize v2.14.7's `getExtraPath` filters for known zipped icon packs
 * while remaining resilient across upstream version bumps inside zip top-level dirs.
 */
function matchesPackZipSubpath(packName: string, entryPath: string): boolean {
  const norm = entryPath.replace(/\\/g, '/');
  if (!norm.toLowerCase().endsWith('.svg')) return false;
  if (norm.startsWith('/') || norm.includes('..') || norm.includes('__MACOSX/')) return false;
  switch (packName) {
    case 'font-awesome-brands':
      return norm.includes('/svgs/brands/') || norm.startsWith('svgs/brands/');
    case 'font-awesome-regular':
      return norm.includes('/svgs/regular/') || norm.startsWith('svgs/regular/');
    case 'font-awesome-solid':
      return norm.includes('/svgs/solid/') || norm.startsWith('svgs/solid/');
    case 'simple-icons':
      return norm.includes('/icons/') || norm.startsWith('icons/') || !norm.includes('/');
    default:
      return true;
  }
}

function safeEvalIconizeRule(rule: IconizeRule, relPath: string, isDir: boolean): boolean {
  if (rule.forTarget === 'files' && isDir) return false;
  if (rule.forTarget === 'folders' && !isDir) return false;
  const target = rule.useFilePath ? relPath : (relPath.split('/').pop() ?? relPath);
  // Guard against overly complex regexes (nested quantifiers) while supporting standard patterns.
  if (/[+*?]\s*[+*?]|(\([^)]*[+*][^)]*\))[+*]/.test(rule.rule)) {
    return target.toLowerCase().includes(rule.rule.toLowerCase());
  }
  try {
    const re = new RegExp(rule.rule);
    return re.test(target);
  } catch {
    return target.toLowerCase().includes(rule.rule.toLowerCase());
  }
}

export interface NotesIconServiceOptions {
  docWorkspaces: DocWorkspaceService;
  notesLinks: NotesLinkIndexService;
  notesVaultConfig: NotesVaultConfigService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

export class NotesIconService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesLinks: NotesLinkIndexService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private notesSync: NotesSyncService | null = null;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };

  /** Per-vault cached Iconize pack index invalidated automatically when directory/zip mtimes change. */
  private readonly packIndexCache = new Map<string, LoadedPackIndex>();
  /** Bounded cache of sanitized SVGs keyed by `${vaultId}\0${cacheKey}`. */
  private readonly svgCache = new Map<string, SanitizedSvgResult>();
  private readonly unsubscribeDeleted: () => void;

  constructor(opts: NotesIconServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.notesLinks = opts.notesLinks;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.logger = opts.logger;

    this.unsubscribeDeleted = this.docWorkspaces.onWorkspaceDeleted((workspaceId) => {
      this.invalidateVault(workspaceId);
    });
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  close(): void {
    this.unsubscribeDeleted();
    this.packIndexCache.clear();
    this.svgCache.clear();
  }

  invalidateVault(vaultId: string): void {
    this.packIndexCache.delete(vaultId);
    const prefix = `${vaultId}\0`;
    for (const key of this.svgCache.keys()) {
      if (key.startsWith(prefix)) {
        this.svgCache.delete(key);
      }
    }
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

  private computePacksFingerprint(packsRealDir: string): string {
    const parts: string[] = [];
    try {
      const rootStat = fs.statSync(packsRealDir);
      parts.push(`root:${Math.floor(rootStat.mtimeMs)}`);
      const dirents = fs.readdirSync(packsRealDir, { withFileTypes: true });
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of dirents) {
        if (d.isSymbolicLink() || d.name.startsWith('.')) continue;
        const full = path.join(packsRealDir, d.name);
        try {
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            parts.push(`d:${d.name}:${Math.floor(st.mtimeMs)}`);
          } else if (st.isFile() && d.name.toLowerCase().endsWith('.zip')) {
            parts.push(`z:${d.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      return 'unreadable';
    }
    return parts.join('|');
  }

  private loadPackIndex(vaultId: string, vaultRealPath: string, iconPacksPath: string): LoadedPackIndex {
    const empty: LoadedPackIndex = {
      fingerprint: 'missing',
      packs: [],
      byLowerIconId: new Map(),
      byPrefixLower: new Map(),
      allItems: [],
    };

    const packsRealDir = resolveSafeVaultSubdirReadOnly(vaultRealPath, iconPacksPath);
    if (!packsRealDir) {
      this.packIndexCache.delete(vaultId);
      return empty;
    }

    const fingerprint = `${iconPacksPath}::${this.computePacksFingerprint(packsRealDir)}`;
    const cached = this.packIndexCache.get(vaultId);
    if (cached && cached.fingerprint === fingerprint) {
      return cached;
    }

    // Clear stale SVG cache entries for this vault when packs change on disk.
    this.invalidateVault(vaultId);

    const byLowerIconId = new Map<string, PackIconLocation>();
    const byPrefixLower = new Map<string, string[]>();
    const packMeta = new Map<string, { prefix: string; count: number; hasDir: boolean; hasZip: boolean }>();

    const registerPackMeta = (packName: string, kind: 'dir' | 'zip'): string => {
      const prefix = createIconPackPrefix(packName);
      let entry = packMeta.get(packName);
      if (!entry) {
        entry = { prefix, count: 0, hasDir: false, hasZip: false };
        packMeta.set(packName, entry);
        const prefixLower = prefix.toLowerCase();
        const existing = byPrefixLower.get(prefixLower) ?? [];
        if (!existing.includes(packName)) {
          existing.push(packName);
          byPrefixLower.set(prefixLower, existing);
        }
      }
      if (kind === 'dir') entry.hasDir = true;
      if (kind === 'zip') entry.hasZip = true;
      return prefix;
    };

    let topEntries: fs.Dirent[];
    try {
      topEntries = fs.readdirSync(packsRealDir, { withFileTypes: true });
    } catch {
      return empty;
    }
    topEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    // 1. Scan extracted/custom pack directories first so extracted SVGs take priority.
    for (const d of topEntries) {
      if (d.isSymbolicLink() || !d.isDirectory() || d.name.startsWith('.')) continue;
      const packName = d.name;
      const packDir = path.join(packsRealDir, packName);
      let packDirReal: string;
      try {
        packDirReal = fs.realpathSync(packDir);
      } catch {
        continue;
      }
      if (!isContained(vaultRealPath, packDirReal)) continue;

      const prefix = registerPackMeta(packName, 'dir');
      if (!prefix) continue;
      const meta = packMeta.get(packName)!;

      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(packDirReal, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (meta.count >= MAX_PACK_ICONS_PER_PACK) break;
        if (f.isSymbolicLink() || !f.isFile() || !f.name.toLowerCase().endsWith('.svg')) continue;
        const normalizedName = getNormalizedIconName(f.name);
        if (!normalizedName) continue;
        const iconId = `${prefix}${normalizedName}`;
        const lowerId = iconId.toLowerCase();
        if (byLowerIconId.has(lowerId)) continue;
        byLowerIconId.set(lowerId, {
          iconId,
          name: normalizedName,
          pack: packName,
          filePath: path.join(packDirReal, f.name),
          zipPath: null,
          zipEntry: null,
        });
        meta.count++;
      }
    }

    // 2. Scan downloaded `.zip` icon packs (read-only, strictly bounded).
    for (const d of topEntries) {
      if (d.isSymbolicLink() || !d.isFile() || d.name.startsWith('.')) continue;
      if (!d.name.toLowerCase().endsWith('.zip')) continue;
      const packName = d.name.slice(0, -4);
      if (!packName) continue;
      const zipAbs = path.join(packsRealDir, d.name);
      const zipBuf = readContainedFileNoFollow(vaultRealPath, zipAbs, MAX_ICONIZE_PACK_ZIP_BYTES);
      if (!zipBuf) continue;

      const prefix = registerPackMeta(packName, 'zip');
      if (!prefix) continue;
      const meta = packMeta.get(packName)!;

      let totalDecompressed = 0;
      let acceptedEntries = 0;
      try {
        const unzipped = unzipSync(new Uint8Array(zipBuf), {
          filter: (file) => {
            if (acceptedEntries >= MAX_PACK_ICONS_PER_PACK) return false;
            if (!matchesPackZipSubpath(packName, file.name)) return false;
            if (file.originalSize <= 0 || file.originalSize > MAX_ICONIZE_PACK_SVG_BYTES) return false;
            if (totalDecompressed + file.originalSize > MAX_ZIP_TOTAL_DECOMPRESSED_BYTES) return false;
            totalDecompressed += file.originalSize;
            acceptedEntries++;
            return true;
          },
        });
        for (const entryName of Object.keys(unzipped)) {
          const base = entryName.split('/').pop() ?? '';
          if (!base.toLowerCase().endsWith('.svg')) continue;
          const normalizedName = getNormalizedIconName(base);
          if (!normalizedName) continue;
          const iconId = `${prefix}${normalizedName}`;
          const lowerId = iconId.toLowerCase();
          if (byLowerIconId.has(lowerId)) continue;
          byLowerIconId.set(lowerId, {
            iconId,
            name: normalizedName,
            pack: packName,
            filePath: null,
            zipPath: zipAbs,
            zipEntry: entryName,
          });
          meta.count++;
        }
      } catch (err) {
        this.logger?.warn(
          { vaultId, packName, err: err instanceof Error ? err.message : String(err) },
          'failed to index Iconize zip pack',
        );
      }
    }

    const packs: VaultIconPackSummary[] = [...packMeta.entries()]
      .filter(([, meta]) => meta.count > 0)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, meta]) => ({
        name,
        prefix: meta.prefix,
        iconCount: meta.count,
        source: meta.hasDir && meta.hasZip ? 'mixed' : meta.hasZip ? 'zip' : 'directory',
      }));

    const allItems: VaultIconCatalogItem[] = [...byLowerIconId.values()]
      .sort((a, b) => (a.iconId < b.iconId ? -1 : a.iconId > b.iconId ? 1 : 0))
      .map((loc) => ({
        iconId: loc.iconId,
        name: loc.name,
        pack: loc.pack,
        kind: 'pack' as const,
      }));

    const result: LoadedPackIndex = {
      fingerprint,
      packs,
      byLowerIconId,
      byPrefixLower,
      allItems,
    };
    this.packIndexCache.set(vaultId, result);
    return result;
  }

  private listCustomIconsOnDisk(vaultRealPath: string): VaultCustomIconSummary[] {
    const customDir = resolveSafeVaultSubdirReadOnly(vaultRealPath, VAULT_CUSTOM_ICONS_DIR);
    if (!customDir) return [];
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(customDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items: VaultCustomIconSummary[] = [];
    for (const d of dirents) {
      if (items.length >= MAX_CUSTOM_ICONS_PER_VAULT) break;
      if (d.isSymbolicLink() || !d.isFile() || !d.name.toLowerCase().endsWith('.svg')) continue;
      const stem = d.name.slice(0, -4);
      if (!CUSTOM_ICON_NAME_RE.test(stem)) continue;
      try {
        const st = fs.lstatSync(path.join(customDir, d.name));
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_CUSTOM_ICON_SVG_BYTES) continue;
        items.push({
          name: stem,
          iconId: `${CUSTOM_ICON_PREFIX}${stem}`,
          sizeBytes: st.size,
        });
      } catch {
        // ignore
      }
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return items;
  }

  private cacheSvg(vaultId: string, cacheKey: string, result: SanitizedSvgResult): void {
    if (this.svgCache.size > 1_500) {
      const firstKey = this.svgCache.keys().next().value;
      if (firstKey !== undefined) this.svgCache.delete(firstKey);
    }
    this.svgCache.set(`${vaultId}\0${cacheKey}`, result);
  }

  private loadCustomSvg(vaultId: string, vaultRealPath: string, name: string): SanitizedSvgResult | null {
    if (!CUSTOM_ICON_NAME_RE.test(name)) return null;
    const customDir = resolveSafeVaultSubdirReadOnly(vaultRealPath, VAULT_CUSTOM_ICONS_DIR);
    if (!customDir) return null;
    const filePath = path.join(customDir, `${name}.svg`);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_CUSTOM_ICON_SVG_BYTES) {
      return null;
    }
    const cacheKey = `custom:${name}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    const cached = this.svgCache.get(`${vaultId}\0${cacheKey}`);
    if (cached) return cached;

    const buf = readContainedFileNoFollow(vaultRealPath, filePath, MAX_CUSTOM_ICON_SVG_BYTES);
    if (!buf) return null;
    const sanitized = sanitizeIconSvg(buf.toString('utf8'), MAX_CUSTOM_ICON_SVG_BYTES);
    if (!sanitized.ok) return null;
    const result: SanitizedSvgResult = {
      svg: sanitized.svg,
      dataUrl: svgToDataUrl(sanitized.svg),
      isMulticolor: sanitized.isMulticolor,
    };
    this.cacheSvg(vaultId, cacheKey, result);
    return result;
  }

  private loadPackSvg(
    vaultId: string,
    vaultRealPath: string,
    loc: PackIconLocation,
  ): SanitizedSvgResult | null {
    if (loc.filePath) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(loc.filePath);
      } catch {
        return null;
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_ICONIZE_PACK_SVG_BYTES) {
        return null;
      }
      const cacheKey = `pack:${loc.iconId}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
      const cached = this.svgCache.get(`${vaultId}\0${cacheKey}`);
      if (cached) return cached;

      const buf = readContainedFileNoFollow(vaultRealPath, loc.filePath, MAX_ICONIZE_PACK_SVG_BYTES);
      if (!buf) return null;
      const sanitized = sanitizeIconSvg(buf.toString('utf8'), MAX_ICONIZE_PACK_SVG_BYTES);
      if (!sanitized.ok) return null;
      const result: SanitizedSvgResult = {
        svg: sanitized.svg,
        dataUrl: svgToDataUrl(sanitized.svg),
        isMulticolor: sanitized.isMulticolor,
      };
      this.cacheSvg(vaultId, cacheKey, result);
      return result;
    }

    if (loc.zipPath && loc.zipEntry) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(loc.zipPath);
      } catch {
        return null;
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_ICONIZE_PACK_ZIP_BYTES) {
        return null;
      }
      const cacheKey = `zip:${loc.iconId}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
      const cached = this.svgCache.get(`${vaultId}\0${cacheKey}`);
      if (cached) return cached;

      const zipBuf = readContainedFileNoFollow(vaultRealPath, loc.zipPath, MAX_ICONIZE_PACK_ZIP_BYTES);
      if (!zipBuf) return null;
      try {
        const targetEntry = loc.zipEntry;
        const unzipped = unzipSync(new Uint8Array(zipBuf), {
          filter: (file) => file.name === targetEntry && file.originalSize <= MAX_ICONIZE_PACK_SVG_BYTES,
        });
        const entryBytes = unzipped[targetEntry];
        if (!entryBytes || entryBytes.byteLength === 0) return null;
        const sanitized = sanitizeIconSvg(Buffer.from(entryBytes).toString('utf8'), MAX_ICONIZE_PACK_SVG_BYTES);
        if (!sanitized.ok) return null;
        const result: SanitizedSvgResult = {
          svg: sanitized.svg,
          dataUrl: svgToDataUrl(sanitized.svg),
          isMulticolor: sanitized.isMulticolor,
        };
        this.cacheSvg(vaultId, cacheKey, result);
        return result;
      } catch {
        return null;
      }
    }

    return null;
  }

  private classifyIcon(
    iconId: string,
    color: string | null,
    source: ResolvedVaultIcon['source'],
    packIndex: LoadedPackIndex,
    customIconSet: ReadonlySet<string>,
    iconizeConfig: ParsedIconizeConfig,
  ): ResolvedVaultIcon {
    if (isEmojiIcon(iconId)) {
      return { icon: iconId, color, source, kind: 'emoji', pack: null };
    }
    const customName = customIconNameFromId(iconId);
    if (customName) {
      return {
        icon: iconId,
        color,
        source,
        kind: customIconSet.has(customName) ? 'custom' : 'missing',
        pack: null,
      };
    }

    const packHit = packIndex.byLowerIconId.get(iconId.toLowerCase());
    if (packHit) {
      // Respect Iconize's native Lucide setting unless custom Lucide pack is explicitly present.
      if (packHit.pack === 'lucide-icons' && iconizeConfig.lucideIconPackType === 'native') {
        return { icon: packHit.iconId, color, source, kind: 'lucide', pack: 'lucide-icons' };
      }
      return { icon: packHit.iconId, color, source, kind: 'pack', pack: packHit.pack };
    }

    const split = splitIconizeName(iconId);
    const bundled = split ? BUNDLED_ICON_PREFIX_MAP[split.prefix.toLowerCase()] : undefined;
    if (bundled) {
      // Built-in bundled icon set (resolved on the client from lazy-loaded `@iconify-json/*`).
      return { icon: iconId, color, source, kind: bundled.kind, pack: bundled.pack };
    }

    // Missing icon pack (e.g. vault clone lacks downloaded Simple Icons pack) -> graceful fallback.
    return { icon: iconId, color, source, kind: 'missing', pack: null };
  }

  /**
   * Computes the full effective icon map, discovered Iconize packs, custom SVGs,
   * and preloaded sanitized SVG data URLs for all currently used pack/custom icons.
   */
  getVaultIcons(vaultId: string): VaultIconsResponse {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const iconize = readIconizeConfig(realRoot);
    const packIndex = this.loadPackIndex(vaultId, realRoot, iconize.iconPacksPath);
    const customIcons = this.listCustomIconsOnDisk(realRoot);
    const customIconSet = new Set(customIcons.map((c) => c.name));

    const frontmatterFields = {
      icon: iconize.iconFrontmatterField,
      color: iconize.iconColorFrontmatterField,
    };

    const vaultCfg = this.notesVaultConfig.getConfig(vaultId);
    const fmIcons = this.notesLinks.getFrontmatterIcons(vaultId, frontmatterFields);

    const icons: Record<string, ResolvedVaultIcon> = {};

    // 4 (lowest): Iconize custom rules (evaluated across current vault tree entries).
    if (iconize.rules.length > 0) {
      let treeEntries: Array<{ path: string; isDir: boolean }> = [];
      try {
        const tree = this.docWorkspaces.listFiles(vaultId);
        treeEntries = tree.entries.map((e) => ({ path: e.path, isDir: e.isDir }));
      } catch {
        treeEntries = [];
      }
      for (const entry of treeEntries) {
        for (const rule of iconize.rules) {
          if (safeEvalIconizeRule(rule, entry.path, entry.isDir)) {
            icons[entry.path] = this.classifyIcon(
              rule.icon,
              rule.color ?? iconize.globalColor,
              'iconize_rule',
              packIndex,
              customIconSet,
              iconize,
            );
            break;
          }
        }
      }
    }

    // 3: Iconize data.json explicit path entries.
    for (const [relPath, entry] of iconize.entries) {
      icons[relPath] = this.classifyIcon(
        entry.icon,
        entry.color ?? iconize.globalColor,
        'iconize',
        packIndex,
        customIconSet,
        iconize,
      );
    }

    // 2: Our own vault.json folderIcons (higher precedence than Iconize data.json).
    for (const [relPath, rawVal] of Object.entries(vaultCfg.config.folderIcons)) {
      const normalized = normalizeVaultFolderIconValue(rawVal);
      if (!normalized) continue;
      icons[relPath] = this.classifyIcon(
        normalized.icon,
        normalizeIconColor(normalized.color),
        'vault_config',
        packIndex,
        customIconSet,
        iconize,
      );
    }

    // 1 (highest): Note frontmatter `icon` / `iconColor`.
    for (const [relPath, fm] of fmIcons) {
      icons[relPath] = this.classifyIcon(
        fm.icon,
        normalizeIconColor(fm.color),
        'frontmatter',
        packIndex,
        customIconSet,
        iconize,
      );
    }

    // Preload sanitized SVGs for referenced `pack` and `custom` icons (bounded).
    const svgs: Record<string, { dataUrl: string; isMulticolor: boolean }> = {};
    let preloadCount = 0;
    let preloadBytes = 0;
    const seenIds = new Set<string>();
    for (const resolved of Object.values(icons)) {
      if (resolved.kind !== 'pack' && resolved.kind !== 'custom') continue;
      if (seenIds.has(resolved.icon)) continue;
      seenIds.add(resolved.icon);
      if (preloadCount >= MAX_PRELOAD_SVGS || preloadBytes >= MAX_PRELOAD_SVG_TOTAL_BYTES) break;

      let loaded: SanitizedSvgResult | null = null;
      if (resolved.kind === 'custom') {
        const name = customIconNameFromId(resolved.icon);
        if (name) loaded = this.loadCustomSvg(vaultId, realRoot, name);
      } else {
        const loc = packIndex.byLowerIconId.get(resolved.icon.toLowerCase());
        if (loc) loaded = this.loadPackSvg(vaultId, realRoot, loc);
      }
      if (loaded) {
        if (preloadBytes + loaded.dataUrl.length <= MAX_PRELOAD_SVG_TOTAL_BYTES) {
          svgs[resolved.icon] = { dataUrl: loaded.dataUrl, isMulticolor: loaded.isMulticolor };
          preloadCount++;
          preloadBytes += loaded.dataUrl.length;
        }
      }
    }

    return {
      vaultId,
      icons,
      svgs,
      packs: packIndex.packs,
      customIcons,
      frontmatterFields,
      iconizeRecent: iconize.recentlyUsedIcons,
      hasIconizeConfig: iconize.exists,
    };
  }

  /**
   * Resolves effective icons for a specific subset of paths (used by search
   * results enrichment) without triggering a full vault walk or mutating
   * `NotesLinkIndexService`'s file-list cache.
   */
  resolveIconsForPaths(vaultId: string, relPaths: readonly string[]): Map<string, ResolvedVaultIcon> {
    const out = new Map<string, ResolvedVaultIcon>();
    if (relPaths.length === 0) return out;
    try {
      const { realRoot } = this.requireNotesVaultRealPath(vaultId);
      const iconize = readIconizeConfig(realRoot);
      const packIndex = this.loadPackIndex(vaultId, realRoot, iconize.iconPacksPath);
      const customIcons = this.listCustomIconsOnDisk(realRoot);
      const customIconSet = new Set(customIcons.map((c) => c.name));
      const frontmatterFields = {
        icon: iconize.iconFrontmatterField,
        color: iconize.iconColorFrontmatterField,
      };
      const vaultCfg = this.notesVaultConfig.getConfig(vaultId);
      const cachedFm = this.notesLinks.getFrontmatterIcons(vaultId, frontmatterFields, { skipIndex: true });

      for (const p of relPaths) {
        // 1. Frontmatter (from existing index cache or targeted read of this hit file's frontmatter)
        let fm = cachedFm.get(p);
        if (!fm && isMarkdownPath(p)) {
          const buf = readContainedFileNoFollow(realRoot, path.join(realRoot, p), 64 * 1024);
          if (buf) {
            const text = buf.toString('utf8');
            const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
              text.startsWith('\uFEFF') ? text.slice(1) : text,
            );
            if (fmMatch && fmMatch[1]) {
              const iconKeyLower = frontmatterFields.icon.toLowerCase();
              const colorKeyLower = frontmatterFields.color.toLowerCase();
              let foundIcon: string | null = null;
              let foundColor: string | null = null;
              for (const line of fmMatch[1].split(/\r?\n/)) {
                const km = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
                if (!km) continue;
                const k = km[1]!.toLowerCase();
                const rawVal = km[2]!.trim().replace(/^["']|["']$/g, '').trim();
                if (!rawVal || rawVal === 'null' || rawVal === '~') continue;
                if ((k === iconKeyLower || k === 'icon') && !foundIcon) foundIcon = rawVal;
                if ((k === colorKeyLower || k === 'iconcolor') && !foundColor) foundColor = rawVal;
              }
              if (foundIcon) {
                fm = { icon: foundIcon, color: foundColor };
              }
            }
          }
        }
        if (fm) {
          out.set(
            p,
            this.classifyIcon(fm.icon, normalizeIconColor(fm.color), 'frontmatter', packIndex, customIconSet, iconize),
          );
          continue;
        }
        // 2. vault.json folderIcons
        const cfgVal = normalizeVaultFolderIconValue(vaultCfg.config.folderIcons[p]);
        if (cfgVal) {
          out.set(
            p,
            this.classifyIcon(
              cfgVal.icon,
              normalizeIconColor(cfgVal.color),
              'vault_config',
              packIndex,
              customIconSet,
              iconize,
            ),
          );
          continue;
        }
        // 3. Iconize explicit entry
        const iconizeEntry = iconize.entries.get(p);
        if (iconizeEntry) {
          out.set(
            p,
            this.classifyIcon(
              iconizeEntry.icon,
              iconizeEntry.color ?? iconize.globalColor,
              'iconize',
              packIndex,
              customIconSet,
              iconize,
            ),
          );
          continue;
        }
        // 4. Iconize custom rules
        for (const rule of iconize.rules) {
          if (safeEvalIconizeRule(rule, p, false)) {
            out.set(
              p,
              this.classifyIcon(
                rule.icon,
                rule.color ?? iconize.globalColor,
                'iconize_rule',
                packIndex,
                customIconSet,
                iconize,
              ),
            );
            break;
          }
        }
      }
    } catch {
      // Non-fatal: search results still work without icons.
    }
    return out;
  }

  /**
   * Searches across the vault's Iconize packs and uploaded custom SVGs for the picker.
   */
  searchCatalog(
    vaultId: string,
    opts?: { query?: string; pack?: string; limit?: number },
  ): VaultIconCatalogResponse {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const iconize = readIconizeConfig(realRoot);
    const packIndex = this.loadPackIndex(vaultId, realRoot, iconize.iconPacksPath);
    const customIcons = this.listCustomIconsOnDisk(realRoot);

    const q = (opts?.query ?? '').trim().toLowerCase();
    const packFilter = (opts?.pack ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 80)));

    const combined: VaultIconCatalogItem[] = [];
    if (!packFilter || packFilter === 'custom') {
      for (const c of customIcons) {
        combined.push({
          iconId: c.iconId,
          name: c.name,
          pack: 'custom',
          kind: 'custom',
        });
      }
    }
    for (const item of packIndex.allItems) {
      if (packFilter && packFilter !== 'custom' && item.pack.toLowerCase() !== packFilter) {
        continue;
      }
      if (packFilter === 'custom') continue;
      combined.push(item);
    }

    const matches = q
      ? combined.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.iconId.toLowerCase().includes(q) ||
            item.pack.toLowerCase().includes(q),
        )
      : combined;

    // Prioritize prefix matches over substring matches when searching.
    if (q) {
      matches.sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) || a.iconId.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLowerCase().startsWith(q) || b.iconId.toLowerCase().startsWith(q) ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
        return a.iconId.localeCompare(b.iconId);
      });
    }

    return {
      vaultId,
      items: matches.slice(0, limit),
      total: matches.length,
      truncated: matches.length > limit,
    };
  }

  /**
   * Returns a single sanitized SVG + data URL for a pack icon or custom SVG.
   * Returns `null` when the pack or icon does not exist (caller returns 404).
   */
  getSanitizedSvg(vaultId: string, iconIdRaw: string): SanitizedSvgResult | null {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const iconId = iconIdRaw.trim();
    if (!iconId || iconId.length > 200) return null;

    const customName = customIconNameFromId(iconId);
    if (customName) {
      return this.loadCustomSvg(vaultId, realRoot, customName);
    }

    const iconize = readIconizeConfig(realRoot);
    const packIndex = this.loadPackIndex(vaultId, realRoot, iconize.iconPacksPath);
    const loc = packIndex.byLowerIconId.get(iconId.toLowerCase());
    if (!loc) return null;
    return this.loadPackSvg(vaultId, realRoot, loc);
  }

  /**
   * Fetches sanitized SVG data URLs for a batch of icon IDs (used by the icon picker).
   */
  getSvgBatch(vaultId: string, iconIds: readonly string[]): VaultIconSvgBatchResponse {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const iconize = readIconizeConfig(realRoot);
    const packIndex = this.loadPackIndex(vaultId, realRoot, iconize.iconPacksPath);

    const svgs: Record<string, { dataUrl: string; isMulticolor: boolean }> = {};
    let totalBytes = 0;
    for (const raw of iconIds) {
      const id = raw.trim();
      if (!id || id in svgs) continue;
      let loaded: SanitizedSvgResult | null = null;
      const customName = customIconNameFromId(id);
      if (customName) {
        loaded = this.loadCustomSvg(vaultId, realRoot, customName);
      } else {
        const loc = packIndex.byLowerIconId.get(id.toLowerCase());
        if (loc) loaded = this.loadPackSvg(vaultId, realRoot, loc);
      }
      if (loaded && totalBytes + loaded.dataUrl.length <= MAX_PRELOAD_SVG_TOTAL_BYTES) {
        svgs[id] = { dataUrl: loaded.dataUrl, isMulticolor: loaded.isMulticolor };
        totalBytes += loaded.dataUrl.length;
      }
    }
    return { svgs };
  }

  /**
   * Sanitizes and atomically stores a user-uploaded custom SVG at
   * `<vault>/.pocketagent-notes/icons/<name>.svg`.
   */
  async uploadCustomIcon(vaultId: string, request: UploadCustomIconRequest): Promise<UploadCustomIconResponse> {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const rawName = request.name.trim().replace(/\.svg$/i, '');
    if (!CUSTOM_ICON_NAME_RE.test(rawName)) {
      throw new NotesIconError(
        'Custom icon name must start with a letter or digit and contain only letters, digits, hyphens, and underscores (max 64 chars).',
        'bad_request',
        400,
      );
    }

    const rawBytes = Buffer.byteLength(request.svg, 'utf8');
    if (rawBytes > MAX_CUSTOM_ICON_SVG_BYTES) {
      throw new NotesIconError(
        `Custom SVG exceeds maximum size of ${MAX_CUSTOM_ICON_SVG_BYTES} bytes.`,
        'too_large',
        413,
      );
    }

    const sanitized = sanitizeIconSvg(request.svg, MAX_CUSTOM_ICON_SVG_BYTES);
    if (!sanitized.ok) {
      throw new NotesIconError(sanitized.error, 'bad_request', 400);
    }

    const sanitizedBytes = Buffer.from(sanitized.svg, 'utf8');
    if (sanitizedBytes.byteLength > MAX_CUSTOM_ICON_SVG_BYTES) {
      throw new NotesIconError(
        `Sanitized SVG exceeds maximum size of ${MAX_CUSTOM_ICON_SVG_BYTES} bytes.`,
        'too_large',
        413,
      );
    }

    const run = async (): Promise<UploadCustomIconResponse> => {
      // Ensure `.pocketagent-notes` and `.pocketagent-notes/icons` exist as real contained directories.
      const cfgDir = path.join(realRoot, VAULT_CONFIG_DIR);
      if (!fs.existsSync(cfgDir)) {
        fs.mkdirSync(cfgDir, { mode: 0o755 });
      }
      const cfgStat = fs.lstatSync(cfgDir);
      if (cfgStat.isSymbolicLink() || !cfgStat.isDirectory()) {
        throw new NotesIconError(`${VAULT_CONFIG_DIR} must be a real directory inside the vault.`, 'forbidden', 403);
      }
      const cfgReal = fs.realpathSync(cfgDir);
      if (!isContained(realRoot, cfgReal)) {
        throw new NotesIconError(`${VAULT_CONFIG_DIR} resolves outside the vault root.`, 'forbidden', 403);
      }

      const iconsDir = path.join(cfgReal, 'icons');
      if (!fs.existsSync(iconsDir)) {
        fs.mkdirSync(iconsDir, { mode: 0o755 });
      }
      const iconsStat = fs.lstatSync(iconsDir);
      if (iconsStat.isSymbolicLink() || !iconsStat.isDirectory()) {
        throw new NotesIconError(
          `${VAULT_CUSTOM_ICONS_DIR} must be a real directory inside the vault.`,
          'forbidden',
          403,
        );
      }
      const iconsReal = fs.realpathSync(iconsDir);
      if (!isContained(realRoot, iconsReal)) {
        throw new NotesIconError(`${VAULT_CUSTOM_ICONS_DIR} resolves outside the vault root.`, 'forbidden', 403);
      }

      const targetPath = path.join(iconsReal, `${rawName}.svg`);
      try {
        const existingStat = fs.lstatSync(targetPath);
        if (existingStat.isSymbolicLink()) {
          throw new NotesIconError(`Refusing to overwrite symlink ${VAULT_CUSTOM_ICONS_DIR}/${rawName}.svg.`, 'forbidden', 403);
        }
      } catch (err) {
        if (err instanceof NotesIconError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      const tmpPath = path.join(iconsReal, `.${rawName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      let tmpFd: number | null = null;
      try {
        tmpFd = openNoFollow(
          tmpPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o644,
        );
        fs.writeFileSync(tmpFd, sanitizedBytes);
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

      this.invalidateVault(vaultId);
      const currentCfg = this.notesVaultConfig.getConfig(vaultId);
      this.docWorkspaces.publishWorkspaceEvent(vaultId, {
        type: 'config_changed',
        vaultId,
        version: currentCfg.version,
        changedAt: Date.now(),
      });

      return {
        name: rawName,
        iconId: `${CUSTOM_ICON_PREFIX}${rawName}`,
        sizeBytes: sanitizedBytes.byteLength,
        dataUrl: svgToDataUrl(sanitized.svg),
        isMulticolor: sanitized.isMulticolor,
      };
    };

    return this.notesSync ? this.notesSync.withVaultWriteLock(vaultId, run) : run();
  }

  /**
   * Deletes an uploaded custom SVG at `<vault>/.pocketagent-notes/icons/<name>.svg`.
   */
  async deleteCustomIcon(vaultId: string, nameRaw: string): Promise<void> {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const name = nameRaw.trim().replace(/\.svg$/i, '');
    if (!CUSTOM_ICON_NAME_RE.test(name)) {
      throw new NotesIconError('Invalid custom icon name.', 'bad_request', 400);
    }

    const run = async (): Promise<void> => {
      const iconsDir = resolveSafeVaultSubdirReadOnly(realRoot, VAULT_CUSTOM_ICONS_DIR);
      if (!iconsDir) {
        throw new NotesIconError(`Custom icon "${name}" not found.`, 'not_found', 404);
      }
      const targetPath = path.join(iconsDir, `${name}.svg`);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(targetPath);
      } catch {
        throw new NotesIconError(`Custom icon "${name}" not found.`, 'not_found', 404);
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new NotesIconError(`Refusing to delete non-regular file "${name}.svg".`, 'forbidden', 403);
      }
      fs.unlinkSync(targetPath);
      this.invalidateVault(vaultId);
      const currentCfg = this.notesVaultConfig.getConfig(vaultId);
      this.docWorkspaces.publishWorkspaceEvent(vaultId, {
        type: 'config_changed',
        vaultId,
        version: currentCfg.version,
        changedAt: Date.now(),
      });
    };

    return this.notesSync ? this.notesSync.withVaultWriteLock(vaultId, run) : run();
  }

  /**
   * Sets or removes an icon on a file:
   * - Markdown files: splices `icon` / `iconColor` into YAML frontmatter byte-preservingly.
   * - Non-Markdown files: updates `vault.json` `folderIcons[path]`.
   */
  async setFileIcon(vaultId: string, request: SetNoteFileIconRequest): Promise<SetNoteFileIconResponse> {
    const { realRoot } = this.requireNotesVaultRealPath(vaultId);
    const resolvedPath = this.docWorkspaces.resolveExistingPath(vaultId, request.path);
    const st = fs.lstatSync(resolvedPath.absPath);
    if (!st.isFile()) {
      throw new NotesIconError(
        `"${resolvedPath.relPath}" is not a file; update folder icons via PATCH /config.`,
        'bad_request',
        400,
      );
    }

    const normalizedColor = request.color ? normalizeIconColor(request.color) : null;
    if (request.color && !normalizedColor) {
      throw new NotesIconError('Invalid CSS color value.', 'bad_request', 400);
    }
    if (request.icon && isCustomIconId(request.icon)) {
      const customName = customIconNameFromId(request.icon);
      if (!customName) {
        throw new NotesIconError('Invalid custom icon identifier.', 'bad_request', 400);
      }
    }

    if (isMarkdownPath(resolvedPath.relPath)) {
      const iconize = readIconizeConfig(realRoot);
      const fieldNames = {
        icon: iconize.iconFrontmatterField,
        color: iconize.iconColorFrontmatterField,
      };

      const run = async (): Promise<SetNoteFileIconResponse> => {
        const currentDoc = await this.docWorkspaces.readTextFile(vaultId, resolvedPath.relPath);
        const expectedBaseVersion = request.baseVersion ?? currentDoc.version;
        const nextContent = spliceFrontmatterIcon(
          currentDoc.content,
          { icon: request.icon, color: normalizedColor },
          fieldNames,
        );

        let nextVersion = currentDoc.version;
        if (nextContent !== currentDoc.content) {
          const saved = await this.docWorkspaces.saveTextFile(
            vaultId,
            resolvedPath.relPath,
            nextContent,
            expectedBaseVersion,
            'user',
          );
          nextVersion = saved.version;
        }

        // Refresh derived frontmatter index immediately so subsequent GET /icons sees the update.
        this.notesLinks.indexFile(vaultId, resolvedPath.relPath, { forceHashCheck: true });
        const effective = this.getVaultIcons(vaultId).icons[resolvedPath.relPath] ?? null;
        return {
          ok: true,
          path: resolvedPath.relPath,
          version: nextVersion,
          icon: effective,
        };
      };

      return this.notesSync ? this.notesSync.withVaultWriteLock(vaultId, run) : run();
    }

    // Non-Markdown file (PDF, image, etc.): store in vault.json `folderIcons`.
    const currentCfg = this.notesVaultConfig.getConfig(vaultId);
    const nextVal =
      request.icon === null
        ? null
        : normalizedColor
          ? { icon: request.icon, color: normalizedColor }
          : { icon: request.icon };
    await this.notesVaultConfig.patchConfig(vaultId, {
      baseVersion: currentCfg.version,
      patch: { folderIcons: { [resolvedPath.relPath]: nextVal } },
    });
    const effective = this.getVaultIcons(vaultId).icons[resolvedPath.relPath] ?? null;
    return {
      ok: true,
      path: resolvedPath.relPath,
      version: null,
      icon: effective,
    };
  }
}
