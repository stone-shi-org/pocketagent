import { z } from 'zod';

/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Host-wide shared sticker/clipart
 * library schemas, controlled `occasions` vocabulary, and holiday DTOs.
 */

export const MAX_STICKER_SVG_BYTES = 256 * 1024; // 256 KiB
export const MAX_STICKER_RASTER_BYTES = 4 * 1024 * 1024; // 4 MiB upload limit
export const MAX_STICKER_RASTER_DIM_PX = 512;
export const MAX_CLIPART_ZIP_BYTES = 32 * 1024 * 1024;
export const MAX_CLIPART_PDF_BYTES = 50 * 1024 * 1024;

export const STICKER_OCCASIONS = [
  'new-year',
  'mlk-day',
  'lunar-new-year-eve',
  'lunar-new-year',
  'valentines',
  'presidents-day',
  'lantern-festival',
  'easter',
  'qingming',
  'mothers-day',
  'memorial-day',
  'dragon-boat',
  'juneteenth',
  'fathers-day',
  'independence-day-us',
  'qixi',
  'labor-day',
  'mid-autumn',
  'double-ninth',
  'columbus-day',
  'halloween',
  'veterans-day',
  'thanksgiving-us',
  'dongzhi',
  'christmas',
  'laba',
  'birthday',
  'travel',
  'moving',
  'medical',
] as const;
export type StickerOccasion = (typeof STICKER_OCCASIONS)[number];
export const StickerOccasion = z.enum(STICKER_OCCASIONS);

export const STICKER_CATEGORIES = [
  'holiday',
  'travel',
  'weather',
  'food',
  'activity',
  'mood',
  'icon',
  'seasonal',
  'celebration',
  'planning',
] as const;
export type StickerCategory = (typeof STICKER_CATEGORIES)[number];
export const StickerCategory = z.enum(STICKER_CATEGORIES);

export const StickerFormat = z.enum(['svg', 'png', 'webp']);
export type StickerFormat = z.infer<typeof StickerFormat>;

export const StickerDefaultSizeHint = z.enum(['small', 'medium', 'large']);
export type StickerDefaultSizeHint = z.infer<typeof StickerDefaultSizeHint>;

export const ClipartSticker = z.object({
  id: z.string().min(1).max(120),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(500).default(''),
  tags: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  occasions: z.array(StickerOccasion).max(20).default([]),
  category: z.string().trim().min(1).max(60).default('icon'),
  style: z.string().trim().max(60).default('flat'),
  pack: z.string().trim().min(1).max(120).default('custom'),
  /** Width / height ratio (e.g. `1.0` for square). */
  aspect: z.number().finite().positive().max(20).default(1),
  defaultSize: StickerDefaultSizeHint.default('small'),
  source: z.string().trim().max(240).default('upload'),
  license: z.string().trim().max(120).default('Unknown'),
  attribution: z.string().trim().max(400).default(''),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  format: StickerFormat,
  size: z.number().int().nonnegative(),
  widthPx: z.number().int().positive().optional(),
  heightPx: z.number().int().positive().optional(),
  /** Filename inside `<dataDir>/clipart/assets/` (e.g. `lantern-abcd1234.svg`). */
  fileName: z.string().min(1).max(200),
  aiTagged: z.boolean().optional(),
  aiModel: z.string().max(160).optional(),
  /** PA-299: Original user/agent prompt when `source === 'ai-generated'`. */
  aiPrompt: z.string().max(1000).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ClipartSticker = z.infer<typeof ClipartSticker>;

export const ClipartListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  occasion: StickerOccasion.optional(),
  category: z.string().trim().max(60).optional(),
  pack: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type ClipartListQuery = z.infer<typeof ClipartListQuery>;

export const ClipartListResponse = z.object({
  stickers: z.array(ClipartSticker),
  total: z.number().int().nonnegative(),
  recentIds: z.array(z.string()),
  favoriteIds: z.array(z.string()),
  occasions: z.array(StickerOccasion),
  categories: z.array(z.string()),
  packs: z.array(z.string()),
});
export type ClipartListResponse = z.infer<typeof ClipartListResponse>;

export const UpdateClipartStickerRequest = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(500).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  occasions: z.array(StickerOccasion).max(20).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  style: z.string().trim().max(60).optional(),
  pack: z.string().trim().min(1).max(120).optional(),
  defaultSize: StickerDefaultSizeHint.optional(),
  source: z.string().trim().max(240).optional(),
  license: z.string().trim().max(120).optional(),
  attribution: z.string().trim().max(400).optional(),
});
export type UpdateClipartStickerRequest = z.infer<typeof UpdateClipartStickerRequest>;

export const ClipartPrefsUpdateRequest = z.object({
  favoriteId: z.string().min(1).max(120).optional(),
  favorite: z.boolean().optional(),
  recentId: z.string().min(1).max(120).optional(),
});
export type ClipartPrefsUpdateRequest = z.infer<typeof ClipartPrefsUpdateRequest>;

export const ClipartImportResponse = z.object({
  imported: z.array(ClipartSticker),
  skippedDuplicates: z.number().int().nonnegative(),
  errors: z.array(z.string()),
  extractedFromPdf: z
    .object({
      totalImages: z.number().int().nonnegative(),
      withAlphaCount: z.number().int().nonnegative(),
      deduplicatedCount: z.number().int().nonnegative(),
    })
    .optional(),
  autoTagModel: z.string().nullable().optional(),
});
export type ClipartImportResponse = z.infer<typeof ClipartImportResponse>;

export const StageStickerInVaultRequest = z.object({
  stickerId: z.string().min(1).max(120),
  /** Optional width hint for markdown `![[file.svg|48]]` embed string (default 48). */
  embedWidth: z.number().int().min(12).max(512).optional(),
});
export type StageStickerInVaultRequest = z.infer<typeof StageStickerInVaultRequest>;

export const StageStickerInVaultResponse = z.object({
  ok: z.literal(true),
  sticker: ClipartSticker,
  /** Vault-relative path inside `Assets/clipart/` (e.g. `Assets/clipart/airplane.svg`). */
  assetPath: z.string(),
  /** Basename inside `Assets/clipart/` (e.g. `airplane.svg`). */
  fileName: z.string(),
  sha256: z.string(),
  deduplicated: z.boolean(),
  /** Ready-to-insert inline Obsidian embed (e.g. `![[airplane.svg|48]]`). */
  embedText: z.string(),
});
export type StageStickerInVaultResponse = z.infer<typeof StageStickerInVaultResponse>;

// ---------------------------------------------------------------------------
// Deterministic Holidays (US + Chinese traditional default)

export const DEFAULT_HOLIDAY_REGIONS = ['US', 'CN-TRAD'] as const;

export const HolidayType = z.enum(['public', 'observance', 'bank', 'school', 'optional']);
export type HolidayType = z.infer<typeof HolidayType>;

export const HolidayItem = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  name: z.string(),
  localName: z.string().optional(),
  region: z.string(),
  type: HolidayType,
  occasion: StickerOccasion.nullable(),
  observance: z.boolean(),
});
export type HolidayItem = z.infer<typeof HolidayItem>;

export const ListHolidaysResponse = z.object({
  year: z.number().int().min(1900).max(2100),
  regions: z.array(z.string()),
  holidays: z.array(HolidayItem),
});
export type ListHolidaysResponse = z.infer<typeof ListHolidaysResponse>;

// ---------------------------------------------------------------------------
// PA-299 (Ink Notebooks 4): Remote sticker search/download (Iconify / Openclipart)
// and AI-generated stickers

export const REMOTE_STICKER_SOURCES = ['iconify', 'openclipart'] as const;
export type RemoteStickerSource = (typeof REMOTE_STICKER_SOURCES)[number];
export const RemoteStickerSource = z.enum(REMOTE_STICKER_SOURCES);

export const ICONIFY_PREFIX_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ICONIFY_NAME_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
export const OPENCLIPART_ID_RE = /^\d{1,10}$/;

export const RemoteStickerSearchItem = z.object({
  source: RemoteStickerSource,
  /** Canonical remote identifier (`prefix:name` for Iconify, numeric id string for Openclipart). */
  remoteId: z.string().min(1).max(200),
  /** Iconify collection prefix (e.g. `lucide`, `twemoji`, `fluent-emoji`). */
  prefix: z.string().min(1).max(80).optional(),
  /** Iconify icon name within collection (e.g. `plane`, `christmas-tree`). */
  name: z.string().min(1).max(160),
  /** Human-readable display title. */
  title: z.string().min(1).max(200),
  /** Collection display name (e.g. `Lucide`, `Openclipart`). */
  collection: z.string().min(1).max(160),
  /** Normalized license string (free-to-use only, e.g. `MIT`, `ISC`, `CC0-1.0`). */
  license: z.string().min(1).max(120),
  licenseSpdx: z.string().max(80).optional(),
  licenseUrl: z.string().max(400).optional(),
  author: z.string().max(160).optional(),
  authorUrl: z.string().max(400).optional(),
  attribution: z.string().max(400),
  tags: z.array(z.string().max(60)).max(30).default([]),
});
export type RemoteStickerSearchItem = z.infer<typeof RemoteStickerSearchItem>;

export const RemoteStickerSearchResponse = z.object({
  source: RemoteStickerSource,
  query: z.string(),
  items: z.array(RemoteStickerSearchItem),
  total: z.number().int().nonnegative(),
  filteredOutNonFree: z.number().int().nonnegative(),
});
export type RemoteStickerSearchResponse = z.infer<typeof RemoteStickerSearchResponse>;

export const DownloadRemoteStickerRequest = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('iconify'),
    prefix: z.string().trim().regex(ICONIFY_PREFIX_RE, 'Invalid Iconify collection prefix.'),
    name: z.string().trim().regex(ICONIFY_NAME_RE, 'Invalid Iconify icon name.'),
    autoTag: z.boolean().optional(),
  }),
  z.object({
    source: z.literal('openclipart'),
    id: z.string().trim().regex(OPENCLIPART_ID_RE, 'Invalid Openclipart numeric ID.'),
    title: z.string().trim().max(160).optional(),
    tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    autoTag: z.boolean().optional(),
  }),
]);
export type DownloadRemoteStickerRequest = z.infer<typeof DownloadRemoteStickerRequest>;

export const DownloadRemoteStickerResponse = z.object({
  ok: z.literal(true),
  sticker: ClipartSticker,
  duplicate: z.boolean(),
  autoTagModel: z.string().nullable().optional(),
});
export type DownloadRemoteStickerResponse = z.infer<typeof DownloadRemoteStickerResponse>;

export const STICKER_STYLE_PRESETS = ['flat-sticker', 'line-icon', 'watercolor', 'emoji'] as const;
export type StickerStylePreset = (typeof STICKER_STYLE_PRESETS)[number];
export const StickerStylePreset = z.enum(STICKER_STYLE_PRESETS);

export const STICKER_GENERATION_MODES = ['auto', 'image', 'svg'] as const;
export type StickerGenerationMode = (typeof STICKER_GENERATION_MODES)[number];
export const StickerGenerationMode = z.enum(STICKER_GENERATION_MODES);

export const GenerateStickerRequest = z.object({
  prompt: z.string().trim().min(1).max(600),
  style: StickerStylePreset.default('flat-sticker'),
  /** Generation backend: `auto` uses the configured image model if set, else falls back to vector SVG via a configured chat model. */
  mode: StickerGenerationMode.optional(),
  occasions: z.array(StickerOccasion).max(12).optional(),
  removeBackground: z.boolean().default(true),
  autoTag: z.boolean().optional(),
});
export type GenerateStickerRequest = z.infer<typeof GenerateStickerRequest>;

export const GenerateStickerResponse = z.object({
  ok: z.literal(true),
  sticker: ClipartSticker,
  modelLabel: z.string(),
  providerLabel: z.string(),
  backgroundRemoved: z.boolean(),
  generationMode: z.enum(['image', 'svg']).optional(),
  autoTagModel: z.string().nullable().optional(),
});
export type GenerateStickerResponse = z.infer<typeof GenerateStickerResponse>;

export const StickerGenerateStatusResponse = z.object({
  configured: z.boolean(),
  modelId: z.string().nullable(),
  modelLabel: z.string().nullable(),
  providerLabel: z.string().nullable(),
  providerBaseUrl: z.string().nullable(),
  costDisclosure: z.string(),
  mode: z.enum(['image', 'svg']).nullable().optional(),
  imageConfigured: z.boolean().optional(),
  imageModelLabel: z.string().nullable().optional(),
  imageProviderLabel: z.string().nullable().optional(),
  svgConfigured: z.boolean().optional(),
  svgModelLabel: z.string().nullable().optional(),
  svgProviderLabel: z.string().nullable().optional(),
});
export type StickerGenerateStatusResponse = z.infer<typeof StickerGenerateStatusResponse>;
