import { z } from 'zod';
import { hasWindowsUnsafeFilenameSegment } from './filename-safety.js';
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

/**
 * PA-327 (Notes Knowledge Studio, Phase 1): Optional per-vault `knowledge`
 * section stored in `.pocketagent-notes/vault.json`. Carries its own
 * `formatVersion` / `minReaderVersion` section stamp so older readers can
 * inspect or refuse the section independently without breaking the rest of
 * `vault.json`.
 */
export const VAULT_KNOWLEDGE_SUPPORTED_VERSION = '1.0' as const;
export const VAULT_KNOWLEDGE_MIN_STALE_DAYS = 7;
export const VAULT_KNOWLEDGE_MAX_STALE_DAYS = 3650;
export const DEFAULT_VAULT_KNOWLEDGE_STALE_DAYS = 90;
export const MAX_VAULT_KNOWLEDGE_SOURCES = 100;
export const MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH = 50;
export const DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH = 10;
export const MAX_VAULT_KNOWLEDGE_FOLDER_LENGTH = 240;
export const MAX_VAULT_KNOWLEDGE_FOLDER_DEPTH = 8;

/** PA-341 (Knowledge Import, Phase 2): Custom import category & collection routing limits. */
export const MAX_VAULT_KNOWLEDGE_CATEGORIES = 50;
export const MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS = 80;
export const MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS = 300;
export const MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTING_SOURCES = 100;
export const MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTES_PER_SOURCE = 200;
export const MAX_VAULT_KNOWLEDGE_COLLECTION_NAME_CHARS = 200;
export const VAULT_KNOWLEDGE_CATEGORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const IMPORT_CATEGORY_SKIP = 'skip' as const;
export const IMPORT_COLLECTION_ROUTING_AUTO = 'auto' as const;
export const RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS: ReadonlySet<string> = new Set([
  IMPORT_CATEGORY_SKIP,
  IMPORT_COLLECTION_ROUTING_AUTO,
]);

export const VAULT_KNOWLEDGE_FOLDER_KEYS = ['raw', 'wiki', 'curriculum', 'inbox', 'labs'] as const;
export type VaultKnowledgeFolderKey = (typeof VAULT_KNOWLEDGE_FOLDER_KEYS)[number];

export const DEFAULT_VAULT_KNOWLEDGE_FOLDERS: Readonly<Record<VaultKnowledgeFolderKey, string>> = {
  raw: 'raw',
  wiki: 'wiki',
  curriculum: 'curriculum',
  inbox: 'inbox',
  labs: 'labs',
};

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const DANGEROUS_SCHEME_RE = /^(?:javascript|data|vbscript|file):/i;
export const VAULT_KNOWLEDGE_SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/**
 * Validates a vault-relative folder path for `knowledge.folders.*`.
 * Refuses traversal (`..`, `.`), leading/trailing slashes, backslashes,
 * empty segments, hidden dot-folders (`.obsidian`, `.annotations`, `.git`,
 * `.pocketagent-notes`, etc.), and Windows-unsafe segment names.
 */
export function validateVaultKnowledgeFolderPath(
  raw: unknown,
  fieldName = 'folder',
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${fieldName} must be a non-empty relative folder path.` };
  }
  if (raw.length === 0 || raw.trim().length === 0) {
    return { ok: false, error: `${fieldName} must not be empty.` };
  }
  if (raw.trim() !== raw) {
    return { ok: false, error: `${fieldName} must not have leading or trailing whitespace.` };
  }
  if (raw.length > MAX_VAULT_KNOWLEDGE_FOLDER_LENGTH) {
    return {
      ok: false,
      error: `${fieldName} exceeds maximum length of ${MAX_VAULT_KNOWLEDGE_FOLDER_LENGTH} characters.`,
    };
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: `${fieldName} must not contain control characters.` };
  }
  if (raw.includes('\\')) {
    return { ok: false, error: `${fieldName} must use POSIX "/" separators (backslashes are not allowed).` };
  }
  if (raw.startsWith('/') || raw.endsWith('/')) {
    return { ok: false, error: `${fieldName} must be a relative path without leading or trailing "/".` };
  }
  const segments = raw.split('/');
  if (segments.length > MAX_VAULT_KNOWLEDGE_FOLDER_DEPTH) {
    return {
      ok: false,
      error: `${fieldName} exceeds maximum nesting depth of ${MAX_VAULT_KNOWLEDGE_FOLDER_DEPTH} segments.`,
    };
  }
  for (const segment of segments) {
    if (!segment) {
      return { ok: false, error: `${fieldName} must not contain empty path segments ("//").` };
    }
    if (segment === '.' || segment === '..') {
      return { ok: false, error: `${fieldName} must not contain "." or ".." path traversal segments.` };
    }
    if (segment.startsWith('.')) {
      return {
        ok: false,
        error: `${fieldName} must not reference hidden dot-folders such as "${segment}".`,
      };
    }
    if (hasWindowsUnsafeFilenameSegment(segment)) {
      return {
        ok: false,
        error: `${fieldName} contains an unsafe folder segment "${segment}".`,
      };
    }
  }
  return { ok: true, value: segments.join('/') };
}

export function isValidVaultKnowledgeFolderPath(raw: unknown): raw is string {
  return validateVaultKnowledgeFolderPath(raw).ok;
}

export const VaultKnowledgeFolderPath = z.string().superRefine((val, ctx) => {
  const res = validateVaultKnowledgeFolderPath(val);
  if (!res.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: res.error });
  }
});
export type VaultKnowledgeFolderPath = z.infer<typeof VaultKnowledgeFolderPath>;

export const VaultKnowledgeFolders = z.object({
  raw: VaultKnowledgeFolderPath.default(DEFAULT_VAULT_KNOWLEDGE_FOLDERS.raw),
  wiki: VaultKnowledgeFolderPath.default(DEFAULT_VAULT_KNOWLEDGE_FOLDERS.wiki),
  curriculum: VaultKnowledgeFolderPath.default(DEFAULT_VAULT_KNOWLEDGE_FOLDERS.curriculum),
  inbox: VaultKnowledgeFolderPath.default(DEFAULT_VAULT_KNOWLEDGE_FOLDERS.inbox),
  labs: VaultKnowledgeFolderPath.default(DEFAULT_VAULT_KNOWLEDGE_FOLDERS.labs),
});
export type VaultKnowledgeFolders = z.infer<typeof VaultKnowledgeFolders>;

export const VaultKnowledgeFoldersPatch = z
  .object({
    raw: VaultKnowledgeFolderPath.optional(),
    wiki: VaultKnowledgeFolderPath.optional(),
    curriculum: VaultKnowledgeFolderPath.optional(),
    inbox: VaultKnowledgeFolderPath.optional(),
    labs: VaultKnowledgeFolderPath.optional(),
  })
  .strict();
export type VaultKnowledgeFoldersPatch = z.infer<typeof VaultKnowledgeFoldersPatch>;

export const VaultKnowledgeSourceKind = z.enum(['rss', 'json_feed', 'hf_papers', 'arxiv', 'hn']);
export type VaultKnowledgeSourceKind = z.infer<typeof VaultKnowledgeSourceKind>;

export const VaultKnowledgeSourceTier = z.enum(['vip', 'triage']);
export type VaultKnowledgeSourceTier = z.infer<typeof VaultKnowledgeSourceTier>;

export const VaultKnowledgeSourceAuthority = z.enum(['primary', 'commentary']);
export type VaultKnowledgeSourceAuthority = z.infer<typeof VaultKnowledgeSourceAuthority>;

/**
 * PA-340: Secret-like field names that must NEVER be persisted in
 * `.pocketagent-notes/vault.json` (which is git-committed). Feed bearer tokens
 * live strictly encrypted in SQLite `note_feed_source_secrets`.
 */
export const FORBIDDEN_VAULT_KNOWLEDGE_SOURCE_SECRET_KEYS: ReadonlySet<string> = new Set([
  'authToken',
  'bearerToken',
  'token',
  'secret',
  'auth_token',
  'bearer_token',
  'authorization',
  'apiKey',
  'api_key',
  'password',
]);

export function validateKnowledgeSourceUrlOrQuery(
  kind: VaultKnowledgeSourceKind,
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Source urlOrQuery must not be empty.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'Source urlOrQuery exceeds maximum length of 2048 characters.' };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, error: 'Source urlOrQuery must not contain control characters.' };
  }
  if (DANGEROUS_SCHEME_RE.test(trimmed)) {
    return { ok: false, error: 'Source urlOrQuery uses a forbidden URI scheme.' };
  }
  const requiresHttpUrl = kind === 'rss' || kind === 'json_feed';
  if (requiresHttpUrl || trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        error:
          kind === 'rss'
            ? 'RSS source urlOrQuery must be a valid http:// or https:// URL.'
            : kind === 'json_feed'
              ? 'JSON Feed source urlOrQuery must be a valid http:// or https:// URL.'
              : 'Source URL must be a valid http:// or https:// URL.',
      };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Source URLs must use http:// or https://.' };
    }
    if (!parsed.hostname) {
      return { ok: false, error: 'Source URL must include a hostname.' };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        error: 'Source URLs must not contain embedded credentials; store bearer tokens via the encrypted secret API.',
      };
    }
  }
  return { ok: true, value: trimmed };
}

/**
 * PA-340: Validates an optional per-source `adminUrl` (e.g. a private sidecar's
 * reverse-proxy `/auth` login page) stored in `.pocketagent-notes/vault.json`.
 * Allows `http://` and `https://` only and rejects embedded credentials.
 */
export function validateKnowledgeSourceAdminUrl(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Source adminUrl must not be empty when provided.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'Source adminUrl exceeds maximum length of 2048 characters.' };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, error: 'Source adminUrl must not contain control characters.' };
  }
  if (DANGEROUS_SCHEME_RE.test(trimmed)) {
    return { ok: false, error: 'Source adminUrl uses a forbidden URI scheme.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Source adminUrl must be a valid http:// or https:// URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Source adminUrl must use http:// or https://.' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Source adminUrl must include a hostname.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Source adminUrl must not contain embedded credentials.' };
  }
  return { ok: true, value: trimmed };
}

export const VaultKnowledgeSourceBase = z.object({
  id: z
    .string()
    .trim()
    .regex(
      VAULT_KNOWLEDGE_SOURCE_ID_RE,
      'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
    ),
  name: z.string().trim().min(1).max(160),
  kind: VaultKnowledgeSourceKind,
  urlOrQuery: z.string().trim().min(1).max(2048),
  tier: VaultKnowledgeSourceTier,
  authority: VaultKnowledgeSourceAuthority,
  maxItemsPerFetch: z
    .number()
    .int()
    .min(1)
    .max(MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH)
    .default(DEFAULT_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH),
  enabled: z.boolean(),
  /**
   * PA-340: Optional `http(s)://` admin / re-authentication URL (e.g. a
   * sidecar's reverse-proxy `/auth` page) shown when upstream reports
   * `auth_required`.
   */
  adminUrl: z.string().trim().min(1).max(2048).optional(),
  /**
   * PA-340: Runtime-only boolean summary populated on API reads from SQLite
   * `note_feed_source_secrets`. Stripped before writing `.pocketagent-notes/vault.json`.
   */
  hasAuthToken: z.boolean().optional(),
  /**
   * PA-340: Runtime-only boolean summary set to `true` when a stored bearer
   * token exists for this source but is bound to a different origin than the
   * source's current `urlOrQuery` (so the token is withheld until re-saved).
   * Stripped before writing `.pocketagent-notes/vault.json`.
   */
  tokenOriginMismatch: z.boolean().optional(),
});

export const VaultKnowledgeSource = VaultKnowledgeSourceBase.superRefine((src, ctx) => {
  const check = validateKnowledgeSourceUrlOrQuery(src.kind, src.urlOrQuery);
  if (!check.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: check.error,
      path: ['urlOrQuery'],
    });
  }
  if (src.adminUrl !== undefined) {
    const adminCheck = validateKnowledgeSourceAdminUrl(src.adminUrl);
    if (!adminCheck.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: adminCheck.error,
        path: ['adminUrl'],
      });
    }
  }
});
export type VaultKnowledgeSource = z.infer<typeof VaultKnowledgeSource>;

/** Strips runtime-only summary fields before persisting a source to `vault.json`. */
export function stripVaultKnowledgeSourceRuntimeFields(
  source: VaultKnowledgeSource,
): VaultKnowledgeSource {
  const {
    hasAuthToken: _omitAuth,
    tokenOriginMismatch: _omitMismatch,
    ...persisted
  } = source;
  return persisted;
}

export const VaultKnowledgeSourceList = z
  .array(VaultKnowledgeSource)
  .max(MAX_VAULT_KNOWLEDGE_SOURCES)
  .superRefine((sources, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < sources.length; i++) {
      const id = sources[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate knowledge source id "${id}".`,
          path: [i, 'id'],
        });
      }
      seen.add(id);
    }
  });
export type VaultKnowledgeSourceList = z.infer<typeof VaultKnowledgeSourceList>;

/**
 * PA-341 (Knowledge Import, Phase 2): User-extensible import categories stored
 * under `knowledge.categories` in `.pocketagent-notes/vault.json`. Each folder
 * is validated strictly by `validateVaultKnowledgeFolderPath`.
 */
export const VaultKnowledgeCategoryNoteType = z.enum(['raw', 'resource', 'reading']);
export type VaultKnowledgeCategoryNoteType = z.infer<typeof VaultKnowledgeCategoryNoteType>;

export const VaultKnowledgeCategory = z.object({
  id: z
    .string()
    .trim()
    .regex(
      VAULT_KNOWLEDGE_CATEGORY_ID_RE,
      'Category id must be 1-64 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
    )
    .refine(
      (id) => !RESERVED_VAULT_KNOWLEDGE_CATEGORY_IDS.has(id.toLowerCase()) && !isUnsafeConfigKey(id),
      'Category id cannot use reserved names "skip", "auto", or unsafe object keys.',
    ),
  label: z
    .string()
    .trim()
    .min(1, 'Category label must not be empty.')
    .max(MAX_VAULT_KNOWLEDGE_CATEGORY_LABEL_CHARS)
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v),
      'Category label must be a single line without control characters.',
    ),
  description: z
    .string()
    .trim()
    .min(1, 'Category description (1-line classification rubric) must not be empty.')
    .max(MAX_VAULT_KNOWLEDGE_CATEGORY_DESCRIPTION_CHARS)
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v),
      'Category description must be a single line without control characters.',
    ),
  folder: VaultKnowledgeFolderPath,
  noteType: VaultKnowledgeCategoryNoteType,
  sourceTier: VaultKnowledgeSourceAuthority.default('commentary'),
  downloadImages: z.boolean().default(false),
  extractGithubRepos: z.boolean().default(false),
});
export type VaultKnowledgeCategory = z.infer<typeof VaultKnowledgeCategory>;

export const DEFAULT_VAULT_KNOWLEDGE_CATEGORIES: readonly VaultKnowledgeCategory[] = [
  {
    id: 'knowledge',
    label: 'Knowledge',
    description:
      'Deep technical explanations, concepts, tutorials, papers, and reusable insights worth compiling into the wiki.',
    folder: 'raw',
    noteType: 'raw',
    sourceTier: 'commentary',
    downloadImages: true,
    extractGithubRepos: false,
  },
  {
    id: 'github-repos',
    label: 'GitHub Repos',
    description:
      'Open-source tools, libraries, frameworks, and GitHub repository recommendations.',
    folder: 'resources/github-repos',
    noteType: 'resource',
    sourceTier: 'commentary',
    downloadImages: false,
    extractGithubRepos: true,
  },
  {
    id: 'reading',
    label: 'Reading Archive',
    description:
      'Long-form essays, reflections, commentary, and articles worth archiving without wiki compilation.',
    folder: 'archive/reading',
    noteType: 'reading',
    sourceTier: 'commentary',
    downloadImages: true,
    extractGithubRepos: false,
  },
];

export const VaultKnowledgeCategoryList = z
  .array(VaultKnowledgeCategory)
  .max(
    MAX_VAULT_KNOWLEDGE_CATEGORIES,
    `At most ${MAX_VAULT_KNOWLEDGE_CATEGORIES} knowledge categories are allowed.`,
  )
  .superRefine((categories, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < categories.length; i++) {
      const id = categories[i]!.id;
      const lower = id.toLowerCase();
      if (seen.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate knowledge category id "${id}".`,
          path: [i, 'id'],
        });
      }
      seen.add(lower);
    }
  });
export type VaultKnowledgeCategoryList = z.infer<typeof VaultKnowledgeCategoryList>;

/**
 * PA-341: Per-source map of collection/tag name -> default `categoryId`, `'skip'`,
 * or `'auto'`. Source key may be a valid `sourceId` or `'*'` (default across sources).
 */
export const VaultKnowledgeCollectionRouteTarget = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (v) =>
      v === IMPORT_CATEGORY_SKIP ||
      v === IMPORT_COLLECTION_ROUTING_AUTO ||
      (VAULT_KNOWLEDGE_CATEGORY_ID_RE.test(v) && !isUnsafeConfigKey(v)),
    'Collection route target must be "skip", "auto", or a valid category id.',
  );
export type VaultKnowledgeCollectionRouteTarget = z.infer<typeof VaultKnowledgeCollectionRouteTarget>;

export const VaultKnowledgeSourceCollectionRoutes = z
  .record(z.string(), VaultKnowledgeCollectionRouteTarget)
  .superRefine((map, ctx) => {
    const entries = Object.entries(map);
    if (entries.length > MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTES_PER_SOURCE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTES_PER_SOURCE} collection routes per source are allowed.`,
      });
    }
    for (const [collectionName] of entries) {
      if (
        !collectionName.trim() ||
        collectionName.length > MAX_VAULT_KNOWLEDGE_COLLECTION_NAME_CHARS ||
        CONTROL_CHARS_RE.test(collectionName) ||
        isUnsafeConfigKey(collectionName)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid collection or tag name "${collectionName.slice(0, 40)}".`,
          path: [collectionName],
        });
      }
    }
  });
export type VaultKnowledgeSourceCollectionRoutes = z.infer<
  typeof VaultKnowledgeSourceCollectionRoutes
>;

export const VaultKnowledgeCollectionRouting = z
  .record(z.string(), VaultKnowledgeSourceCollectionRoutes)
  .superRefine((routing, ctx) => {
    const entries = Object.entries(routing);
    if (entries.length > MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTING_SOURCES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTING_SOURCES} source routing maps are allowed.`,
      });
    }
    for (const [sourceId] of entries) {
      if (
        isUnsafeConfigKey(sourceId) ||
        (sourceId !== '*' && !VAULT_KNOWLEDGE_SOURCE_ID_RE.test(sourceId))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid collectionRouting source id "${sourceId.slice(0, 40)}".`,
          path: [sourceId],
        });
      }
    }
  });
export type VaultKnowledgeCollectionRouting = z.infer<typeof VaultKnowledgeCollectionRouting>;

export const VaultKnowledgeConfig = z
  .object({
    formatVersion: FormatVersion.optional(),
    minReaderVersion: FormatVersion.optional(),
    enabled: z.boolean().optional(),
    folders: VaultKnowledgeFolders.partial().optional(),
    staleDays: z
      .number()
      .int()
      .min(VAULT_KNOWLEDGE_MIN_STALE_DAYS)
      .max(VAULT_KNOWLEDGE_MAX_STALE_DAYS)
      .optional(),
    sources: VaultKnowledgeSourceList.optional(),
    categories: VaultKnowledgeCategoryList.optional(),
    collectionRouting: VaultKnowledgeCollectionRouting.optional(),
  })
  .passthrough();
export type VaultKnowledgeConfig = z.infer<typeof VaultKnowledgeConfig>;

export interface NormalizedVaultKnowledgeConfig {
  formatVersion: string;
  minReaderVersion: string;
  enabled: boolean;
  folders: VaultKnowledgeFolders;
  staleDays: number;
  sources: VaultKnowledgeSource[];
  categories: VaultKnowledgeCategory[];
  collectionRouting: VaultKnowledgeCollectionRouting;
}

/**
 * Normalizes a `vault.json` `knowledge` section (or absent section) into fully
 * populated, safe defaults. Invalid hand-edited folder paths or malformed
 * entries fall back to safe defaults on read so downstream consumers never act
 * on unsafe paths; `PATCH` strictly rejects invalid values with 400.
 */
export function normalizeVaultKnowledgeConfig(raw: unknown): NormalizedVaultKnowledgeConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const rawFormatVersion =
    typeof obj?.formatVersion === 'string' && FormatVersion.safeParse(obj.formatVersion.trim()).success
      ? obj.formatVersion.trim()
      : VAULT_KNOWLEDGE_SUPPORTED_VERSION;
  const rawMinReaderVersion =
    typeof obj?.minReaderVersion === 'string' && FormatVersion.safeParse(obj.minReaderVersion.trim()).success
      ? obj.minReaderVersion.trim()
      : '1.0';
  const enabled = obj?.enabled === true;

  const rawFolders =
    obj?.folders && typeof obj.folders === 'object' && !Array.isArray(obj.folders)
      ? (obj.folders as Record<string, unknown>)
      : null;
  const folders: VaultKnowledgeFolders = {
    raw: DEFAULT_VAULT_KNOWLEDGE_FOLDERS.raw,
    wiki: DEFAULT_VAULT_KNOWLEDGE_FOLDERS.wiki,
    curriculum: DEFAULT_VAULT_KNOWLEDGE_FOLDERS.curriculum,
    inbox: DEFAULT_VAULT_KNOWLEDGE_FOLDERS.inbox,
    labs: DEFAULT_VAULT_KNOWLEDGE_FOLDERS.labs,
  };
  if (rawFolders) {
    for (const key of VAULT_KNOWLEDGE_FOLDER_KEYS) {
      const check = validateVaultKnowledgeFolderPath(rawFolders[key], `knowledge.folders.${key}`);
      if (check.ok) {
        folders[key] = check.value;
      }
    }
  }

  let staleDays = DEFAULT_VAULT_KNOWLEDGE_STALE_DAYS;
  if (
    typeof obj?.staleDays === 'number' &&
    Number.isInteger(obj.staleDays) &&
    obj.staleDays >= VAULT_KNOWLEDGE_MIN_STALE_DAYS &&
    obj.staleDays <= VAULT_KNOWLEDGE_MAX_STALE_DAYS
  ) {
    staleDays = obj.staleDays;
  }

  const sources: VaultKnowledgeSource[] = [];
  if (Array.isArray(obj?.sources)) {
    const seen = new Set<string>();
    for (const item of obj.sources) {
      if (sources.length >= MAX_VAULT_KNOWLEDGE_SOURCES) break;
      const parsed = VaultKnowledgeSource.safeParse(item);
      if (!parsed.success) continue;
      if (seen.has(parsed.data.id)) continue;
      seen.add(parsed.data.id);
      sources.push(parsed.data);
    }
  }

  let categories: VaultKnowledgeCategory[];
  if (Array.isArray(obj?.categories)) {
    categories = [];
    const seenCatIds = new Set<string>();
    for (const item of obj.categories) {
      if (categories.length >= MAX_VAULT_KNOWLEDGE_CATEGORIES) break;
      const parsed = VaultKnowledgeCategory.safeParse(item);
      if (!parsed.success) continue;
      const lower = parsed.data.id.toLowerCase();
      if (seenCatIds.has(lower)) continue;
      seenCatIds.add(lower);
      categories.push(parsed.data);
    }
  } else {
    categories = DEFAULT_VAULT_KNOWLEDGE_CATEGORIES.map((c) => ({ ...c }));
  }

  const collectionRouting: VaultKnowledgeCollectionRouting = {};
  if (
    obj?.collectionRouting &&
    typeof obj.collectionRouting === 'object' &&
    !Array.isArray(obj.collectionRouting)
  ) {
    let sourceCount = 0;
    for (const [sourceId, rawRoutes] of Object.entries(
      obj.collectionRouting as Record<string, unknown>,
    )) {
      if (sourceCount >= MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTING_SOURCES) break;
      if (
        isUnsafeConfigKey(sourceId) ||
        (sourceId !== '*' && !VAULT_KNOWLEDGE_SOURCE_ID_RE.test(sourceId))
      ) {
        continue;
      }
      if (!rawRoutes || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) continue;
      const cleanRoutes: Record<string, VaultKnowledgeCollectionRouteTarget> = {};
      let routeCount = 0;
      for (const [colName, rawTarget] of Object.entries(rawRoutes as Record<string, unknown>)) {
        if (routeCount >= MAX_VAULT_KNOWLEDGE_COLLECTION_ROUTES_PER_SOURCE) break;
        if (
          !colName.trim() ||
          colName.length > MAX_VAULT_KNOWLEDGE_COLLECTION_NAME_CHARS ||
          CONTROL_CHARS_RE.test(colName) ||
          isUnsafeConfigKey(colName)
        ) {
          continue;
        }
        const parsedTarget = VaultKnowledgeCollectionRouteTarget.safeParse(rawTarget);
        if (!parsedTarget.success) continue;
        cleanRoutes[colName] = parsedTarget.data;
        routeCount++;
      }
      if (routeCount > 0) {
        collectionRouting[sourceId] = cleanRoutes;
        sourceCount++;
      }
    }
  }

  return {
    formatVersion: rawFormatVersion,
    minReaderVersion: rawMinReaderVersion,
    enabled,
    folders,
    staleDays,
    sources,
    categories,
    collectionRouting,
  };
}

export const VaultConfigData = z
  .object({
    formatVersion: z.string(),
    minReaderVersion: z.string(),
    folderIcons: VaultFolderIcons,
    dashboards: VaultDashboardsConfig,
    quickTask: VaultQuickTaskConfig.optional(),
    calendar: VaultCalendarConfig.optional(),
    holidays: VaultHolidaysConfig.optional(),
    knowledge: VaultKnowledgeConfig.optional(),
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
