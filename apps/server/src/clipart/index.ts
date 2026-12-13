import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import {
  MAX_CLIPART_PDF_BYTES,
  MAX_CLIPART_ZIP_BYTES,
  MAX_STICKER_RASTER_BYTES,
  MAX_STICKER_SVG_BYTES,
  sanitizeIconSvg,
  STICKER_CATEGORIES,
  STICKER_OCCASIONS,
  svgToDataUrl,
  type ClipartImportResponse,
  type ClipartListQuery,
  type ClipartListResponse,
  type ClipartSticker,
  type StageStickerInVaultResponse,
  type StickerDefaultSizeHint,
  type StickerFormat,
  type StickerOccasion,
  type UpdateClipartStickerRequest,
} from '@pocketagent/protocol';
import { extractPdfImages } from '../attachments/extract.js';
import {
  DocWorkspaceNotFoundError,
  type DocMutationActor,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import type { NotesSyncService } from '../notes/sync.js';
import { STARTER_STICKERS } from './starter-pack.js';

/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Host-wide shared sticker/clipart
 * library under `<dataDir>/clipart/`.
 *
 * Security & storage invariants:
 * - Library lives strictly under `<dataDir>/clipart/` (never synced by git).
 * - Placed stickers are copied into `<vault>/Assets/clipart/` deduplicated by
 *   SHA-256 so vaults stay self-contained across git clones.
 * - Every SVG is sanitized via `sanitizeIconSvg` on import and rendered via
 *   `<img>` only.
 * - PDF sticker extraction runs in the sandboxed PA-137 child process.
 */

const MAX_ZIP_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const MAX_RECENT_IDS = 40;
const MAX_THUMBNAIL_BYTES = 256 * 1024;

const OCCASION_SET = new Set<string>(STICKER_OCCASIONS);

export type ClipartErrorCode = 'bad_request' | 'not_found' | 'too_large' | 'not_configured';

export class ClipartError extends Error {
  override readonly name = 'ClipartError';
  constructor(
    message: string,
    readonly code: ClipartErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface StickerAutoTagResult {
  name?: string;
  description?: string;
  tags?: string[];
  occasions?: StickerOccasion[];
  category?: string;
  modelUsed?: string | null;
}

export type StickerAutoTagger = (input: {
  sticker: ClipartSticker;
  bytes: Buffer;
}) => Promise<StickerAutoTagResult | null>;

export interface ClipartServiceOptions {
  dataDir: string;
  docWorkspaces?: DocWorkspaceService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

interface ClipartPrefs {
  recentIds: string[];
  favoriteIds: string[];
  seededStarterIds: string[];
}

function sha256Buffer(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function slugifyName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'sticker'
  );
}

function humanizeFilename(raw: string): string {
  const base = path.basename(raw).replace(/\.[^.]+$/, '');
  const spaced = base
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return 'Sticker';
  return spaced.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 120);
}

function parseSvgDimensions(svg: string): { widthPx: number; heightPx: number; aspect: number } {
  const vbMatch = /\bviewBox\s*=\s*["']\s*[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*["']/i.exec(
    svg,
  );
  if (vbMatch?.[1] && vbMatch[2]) {
    const w = Number(vbMatch[1]);
    const h = Number(vbMatch[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return {
        widthPx: Math.max(1, Math.round(w)),
        heightPx: Math.max(1, Math.round(h)),
        aspect: Math.round((w / h) * 1000) / 1000,
      };
    }
  }
  return { widthPx: 64, heightPx: 64, aspect: 1 };
}

function parsePngDimensions(buf: Buffer): { widthPx: number; heightPx: number } | null {
  if (buf.length < 24) return null;
  const sig = buf.subarray(0, 8);
  if (
    sig[0] !== 0x89 ||
    sig[1] !== 0x50 ||
    sig[2] !== 0x4e ||
    sig[3] !== 0x47 ||
    sig[4] !== 0x0d ||
    sig[5] !== 0x0a ||
    sig[6] !== 0x1a ||
    sig[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const widthPx = buf.readUInt32BE(16);
  const heightPx = buf.readUInt32BE(20);
  if (widthPx < 1 || heightPx < 1 || widthPx > 8192 || heightPx > 8192) return null;
  return { widthPx, heightPx };
}

function parseWebpDimensions(buf: Buffer): { widthPx: number; heightPx: number } | null {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    if (w >= 1 && h >= 1 && w <= 8192 && h <= 8192) return { widthPx: w, heightPx: h };
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const b = buf.readUInt32LE(21);
    const w = (b & 0x3fff) + 1;
    const h = ((b >> 14) & 0x3fff) + 1;
    if (w >= 1 && h >= 1 && w <= 8192 && h <= 8192) return { widthPx: w, heightPx: h };
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    if (w >= 1 && h >= 1 && w <= 8192 && h <= 8192) return { widthPx: w, heightPx: h };
  }
  return { widthPx: 128, heightPx: 128 };
}

function detectFormatFromNameOrBytes(fileName: string, bytes: Buffer): StickerFormat | null {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.svg') return 'svg';
  if (ext === '.png') return 'png';
  if (ext === '.webp') return 'webp';
  if (parsePngDimensions(bytes)) return 'png';
  if (parseWebpDimensions(bytes)) return 'webp';
  const head = bytes.subarray(0, 512).toString('utf8');
  if (/<svg\b/i.test(head)) return 'svg';
  return null;
}

const DEFAULT_NOTICE_CONTENT = `# PocketAgent Clipart Library Notices

- **PocketAgent Starter Clipart Pack** (\`pocketagent-starter\`): MIT License, Copyright (c) 2026 Stone Shi / PocketAgent Contributors.
- **date-holidays** (holiday calendar engine & data): ISC License (code) and CC BY-SA 4.0 (holiday data).
- **lunar-javascript** (Chinese lunisolar & solar-term calendar): MIT License, Copyright (c) 2018 6tail.
- **Iconify API** (<https://api.iconify.design>): Free-to-use open-source icon sets only; each downloaded sticker records its collection's license and attribution.
- **Openclipart** (<https://openclipart.org>): CC0-1.0 Public Domain clipart.
`;

export class ClipartService {
  readonly rootDir: string;
  private readonly assetsDir: string;
  private readonly stagingDir: string;
  private readonly catalogPath: string;
  private readonly prefsPath: string;
  private readonly noticePath: string;
  private readonly docWorkspaces?: DocWorkspaceService;
  private readonly logger?: ClipartServiceOptions['logger'];
  private notesSync: NotesSyncService | null = null;
  private initialized = false;
  private writeChain: Promise<unknown> = Promise.resolve();

  private stickers: ClipartSticker[] = [];
  private prefs: ClipartPrefs = { recentIds: [], favoriteIds: [], seededStarterIds: [] };

  constructor(opts: ClipartServiceOptions) {
    this.rootDir = path.join(path.resolve(opts.dataDir), 'clipart');
    this.assetsDir = path.join(this.rootDir, 'assets');
    this.stagingDir = path.join(this.rootDir, 'staging');
    this.catalogPath = path.join(this.rootDir, 'catalog.json');
    this.prefsPath = path.join(this.rootDir, 'prefs.json');
    this.noticePath = path.join(this.rootDir, 'NOTICE.md');
    this.docWorkspaces = opts.docWorkspaces;
    this.logger = opts.logger;
  }

  attachSyncService(sync: NotesSyncService): void {
    this.notesSync = sync;
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async atomicWriteJson(targetPath: string, data: unknown): Promise<void> {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await fsp.rename(tmp, targetPath);
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.withWriteLock(async () => {
      if (this.initialized) return;
      await fsp.mkdir(this.assetsDir, { recursive: true });

      if (fs.existsSync(this.catalogPath)) {
        try {
          const raw = JSON.parse(await fsp.readFile(this.catalogPath, 'utf8'));
          if (Array.isArray(raw)) {
            this.stickers = raw;
          }
        } catch {
          this.stickers = [];
        }
      }

      if (fs.existsSync(this.prefsPath)) {
        try {
          const raw = JSON.parse(await fsp.readFile(this.prefsPath, 'utf8')) as Partial<ClipartPrefs>;
          this.prefs = {
            recentIds: Array.isArray(raw.recentIds) ? raw.recentIds.filter((x) => typeof x === 'string') : [],
            favoriteIds: Array.isArray(raw.favoriteIds) ? raw.favoriteIds.filter((x) => typeof x === 'string') : [],
            seededStarterIds: Array.isArray(raw.seededStarterIds)
              ? raw.seededStarterIds.filter((x) => typeof x === 'string')
              : [],
          };
        } catch {
          this.prefs = { recentIds: [], favoriteIds: [], seededStarterIds: [] };
        }
      }

      if (!fs.existsSync(this.noticePath)) {
        await fsp.writeFile(this.noticePath, DEFAULT_NOTICE_CONTENT, 'utf8');
      }

      // Seed any missing starter stickers not yet recorded in `seededStarterIds`
      const seededSet = new Set(this.prefs.seededStarterIds);
      const existingIds = new Set(this.stickers.map((s) => s.id));
      let changedCatalog = false;
      let changedPrefs = false;
      const nowIso = new Date().toISOString();

      for (const spec of STARTER_STICKERS) {
        if (seededSet.has(spec.id) && existingIds.has(spec.id)) continue;
        if (seededSet.has(spec.id)) continue;

        const sanitized = sanitizeIconSvg(spec.svg, MAX_STICKER_SVG_BYTES);
        if (!sanitized.ok) continue;
        const bytes = Buffer.from(sanitized.svg, 'utf8');
        const sha256 = sha256Buffer(bytes);
        const dims = parseSvgDimensions(sanitized.svg);
        const fileName = `${slugifyName(spec.id)}-${sha256.slice(0, 8)}.svg`;
        const assetPath = path.join(this.assetsDir, fileName);
        if (!fs.existsSync(assetPath)) {
          await fsp.writeFile(assetPath, bytes);
        }

        if (!existingIds.has(spec.id)) {
          this.stickers.push({
            id: spec.id,
            name: spec.name,
            description: spec.description,
            tags: [...spec.tags],
            occasions: [...spec.occasions],
            category: spec.category,
            style: spec.style,
            pack: spec.pack,
            aspect: dims.aspect,
            defaultSize: spec.defaultSize,
            source: 'bundled',
            license: spec.license,
            attribution: spec.attribution,
            sha256,
            format: 'svg',
            size: bytes.byteLength,
            widthPx: dims.widthPx,
            heightPx: dims.heightPx,
            fileName,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          existingIds.add(spec.id);
          changedCatalog = true;
        }
        seededSet.add(spec.id);
        this.prefs.seededStarterIds.push(spec.id);
        changedPrefs = true;
      }

      if (changedCatalog) await this.atomicWriteJson(this.catalogPath, this.stickers);
      if (changedPrefs) await this.atomicWriteJson(this.prefsPath, this.prefs);
      this.initialized = true;
    });
  }

  async list(query?: ClipartListQuery): Promise<ClipartListResponse> {
    await this.ensureInitialized();
    const qLower = query?.q?.trim().toLowerCase() ?? '';
    const qTokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];
    const occasionFilter = query?.occasion;
    const categoryFilter = query?.category?.trim().toLowerCase();
    const packFilter = query?.pack?.trim().toLowerCase();
    const limit = query?.limit ?? 200;

    const favSet = new Set(this.prefs.favoriteIds);
    const recentRank = new Map<string, number>();
    this.prefs.recentIds.forEach((id, idx) => recentRank.set(id, idx));

    const matched = this.stickers.filter((s) => {
      if (occasionFilter && !s.occasions.includes(occasionFilter)) return false;
      if (categoryFilter && s.category.toLowerCase() !== categoryFilter) return false;
      if (packFilter && s.pack.toLowerCase() !== packFilter) return false;
      if (qTokens.length > 0) {
        const haystack = [
          s.id,
          s.name,
          s.description,
          s.category,
          s.pack,
          ...s.tags,
          ...s.occasions,
        ]
          .join(' ')
          .toLowerCase();
        for (const tok of qTokens) {
          if (!haystack.includes(tok)) return false;
        }
      }
      return true;
    });

    matched.sort((a, b) => {
      const fa = favSet.has(a.id) ? 0 : 1;
      const fb = favSet.has(b.id) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      const ra = recentRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = recentRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    const categories = new Set<string>(STICKER_CATEGORIES);
    const packs = new Set<string>();
    for (const s of this.stickers) {
      if (s.category) categories.add(s.category);
      if (s.pack) packs.add(s.pack);
    }

    return {
      stickers: matched.slice(0, limit),
      total: matched.length,
      recentIds: this.prefs.recentIds,
      favoriteIds: this.prefs.favoriteIds,
      occasions: [...STICKER_OCCASIONS],
      categories: [...categories].sort(),
      packs: [...packs].sort(),
    };
  }

  async getSticker(id: string): Promise<ClipartSticker | null> {
    await this.ensureInitialized();
    return this.stickers.find((s) => s.id === id) ?? null;
  }

  async readStickerAsset(id: string): Promise<{ sticker: ClipartSticker; bytes: Buffer; mimeType: string }> {
    await this.ensureInitialized();
    const sticker = this.stickers.find((s) => s.id === id);
    if (!sticker) {
      throw new ClipartError(`Sticker not found: ${id}`, 'not_found', 404);
    }
    const abs = path.join(this.assetsDir, sticker.fileName);
    if (!fs.existsSync(abs)) {
      throw new ClipartError(`Sticker asset file missing for ${id}`, 'not_found', 404);
    }
    const bytes = await fsp.readFile(abs);
    const mimeType =
      sticker.format === 'svg'
        ? 'image/svg+xml; charset=utf-8'
        : sticker.format === 'png'
          ? 'image/png'
          : 'image/webp';
    return { sticker, bytes, mimeType };
  }

  async getThumbnailDataUrl(id: string): Promise<string | null> {
    try {
      const { sticker, bytes } = await this.readStickerAsset(id);
      if (bytes.byteLength > MAX_THUMBNAIL_BYTES) return null;
      if (sticker.format === 'svg') {
        return svgToDataUrl(bytes.toString('utf8'));
      }
      const mime = sticker.format === 'png' ? 'image/png' : 'image/webp';
      return `data:${mime};base64,${bytes.toString('base64')}`;
    } catch {
      return null;
    }
  }

  async updateSticker(id: string, patch: UpdateClipartStickerRequest): Promise<ClipartSticker> {
    await this.ensureInitialized();
    return this.withWriteLock(async () => {
      const idx = this.stickers.findIndex((s) => s.id === id);
      if (idx < 0) throw new ClipartError(`Sticker not found: ${id}`, 'not_found', 404);
      const prev = this.stickers[idx]!;
      const next: ClipartSticker = {
        ...prev,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.tags !== undefined ? { tags: [...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
        ...(patch.occasions !== undefined ? { occasions: [...new Set(patch.occasions)] } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.style !== undefined ? { style: patch.style } : {}),
        ...(patch.pack !== undefined ? { pack: patch.pack } : {}),
        ...(patch.defaultSize !== undefined ? { defaultSize: patch.defaultSize } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.license !== undefined ? { license: patch.license } : {}),
        ...(patch.attribution !== undefined ? { attribution: patch.attribution } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.stickers[idx] = next;
      await this.atomicWriteJson(this.catalogPath, this.stickers);
      return next;
    });
  }

  async deleteSticker(id: string): Promise<void> {
    await this.ensureInitialized();
    await this.withWriteLock(async () => {
      const idx = this.stickers.findIndex((s) => s.id === id);
      if (idx < 0) throw new ClipartError(`Sticker not found: ${id}`, 'not_found', 404);
      const removed = this.stickers[idx]!;
      this.stickers.splice(idx, 1);
      this.prefs.favoriteIds = this.prefs.favoriteIds.filter((x) => x !== id);
      this.prefs.recentIds = this.prefs.recentIds.filter((x) => x !== id);
      await this.atomicWriteJson(this.catalogPath, this.stickers);
      await this.atomicWriteJson(this.prefsPath, this.prefs);
      const stillReferenced = this.stickers.some((s) => s.fileName === removed.fileName);
      if (!stillReferenced) {
        await fsp.rm(path.join(this.assetsDir, removed.fileName), { force: true }).catch(() => undefined);
      }
    });
  }

  async updatePrefs(opts: {
    favoriteId?: string;
    favorite?: boolean;
    recentId?: string;
  }): Promise<{ recentIds: string[]; favoriteIds: string[] }> {
    await this.ensureInitialized();
    return this.withWriteLock(async () => {
      if (opts.favoriteId) {
        const exists = this.stickers.some((s) => s.id === opts.favoriteId);
        if (!exists) throw new ClipartError(`Sticker not found: ${opts.favoriteId}`, 'not_found', 404);
        const set = new Set(this.prefs.favoriteIds);
        if (opts.favorite === false) set.delete(opts.favoriteId);
        else set.add(opts.favoriteId);
        this.prefs.favoriteIds = [...set];
      }
      if (opts.recentId) {
        const exists = this.stickers.some((s) => s.id === opts.recentId);
        if (exists) {
          this.prefs.recentIds = [
            opts.recentId,
            ...this.prefs.recentIds.filter((x) => x !== opts.recentId),
          ].slice(0, MAX_RECENT_IDS);
        }
      }
      await this.atomicWriteJson(this.prefsPath, this.prefs);
      return { recentIds: this.prefs.recentIds, favoriteIds: this.prefs.favoriteIds };
    });
  }

  /**
   * Appends a single deduplicated attribution bullet line to `<dataDir>/clipart/NOTICE.md`.
   */
  async appendNoticeEntry(entryLine: string): Promise<void> {
    const trimmed = entryLine.trim();
    if (!trimmed) return;
    await this.ensureInitialized();
    await this.withWriteLock(async () => {
      const existing = fs.existsSync(this.noticePath)
        ? await fsp.readFile(this.noticePath, 'utf8').catch(() => DEFAULT_NOTICE_CONTENT)
        : DEFAULT_NOTICE_CONTENT;
      if (existing.includes(trimmed)) return;
      const sep = existing.endsWith('\n') ? '' : '\n';
      await fsp.writeFile(this.noticePath, `${existing}${sep}${trimmed}\n`, 'utf8');
    });
  }

  private async ingestSingleValidatedAsset(opts: {
    fileName: string;
    bytes: Buffer;
    name?: string;
    description?: string;
    tags?: string[];
    occasions?: StickerOccasion[];
    category?: string;
    style?: string;
    pack?: string;
    defaultSize?: StickerDefaultSizeHint;
    source?: string;
    license?: string;
    attribution?: string;
    aiPrompt?: string;
    aiModel?: string;
    autoTagger?: StickerAutoTagger | null;
    mergeAutoTag?: boolean;
  }): Promise<{ duplicate: boolean; sticker: ClipartSticker; autoTagModel?: string | null }> {
    const fmt = detectFormatFromNameOrBytes(opts.fileName, opts.bytes);
    if (!fmt) {
      throw new ClipartError(`Unsupported sticker format for "${opts.fileName}" (expected SVG, PNG, or WebP).`, 'bad_request', 400);
    }

    let finalBytes: Buffer;
    let widthPx: number;
    let heightPx: number;
    if (fmt === 'svg') {
      if (opts.bytes.byteLength > MAX_STICKER_SVG_BYTES) {
        throw new ClipartError(`SVG "${opts.fileName}" exceeds ${MAX_STICKER_SVG_BYTES} bytes.`, 'too_large', 413);
      }
      const sanitized = sanitizeIconSvg(opts.bytes.toString('utf8'), MAX_STICKER_SVG_BYTES);
      if (!sanitized.ok) {
        throw new ClipartError(`SVG "${opts.fileName}" failed sanitization: ${sanitized.error}`, 'bad_request', 400);
      }
      finalBytes = Buffer.from(sanitized.svg, 'utf8');
      const dims = parseSvgDimensions(sanitized.svg);
      widthPx = dims.widthPx;
      heightPx = dims.heightPx;
    } else if (fmt === 'png') {
      if (opts.bytes.byteLength > MAX_STICKER_RASTER_BYTES) {
        throw new ClipartError(`PNG "${opts.fileName}" exceeds size limit.`, 'too_large', 413);
      }
      const dims = parsePngDimensions(opts.bytes);
      if (!dims) throw new ClipartError(`Invalid PNG header in "${opts.fileName}".`, 'bad_request', 400);
      finalBytes = opts.bytes;
      widthPx = dims.widthPx;
      heightPx = dims.heightPx;
    } else {
      if (opts.bytes.byteLength > MAX_STICKER_RASTER_BYTES) {
        throw new ClipartError(`WebP "${opts.fileName}" exceeds size limit.`, 'too_large', 413);
      }
      const dims = parseWebpDimensions(opts.bytes);
      if (!dims) throw new ClipartError(`Invalid WebP header in "${opts.fileName}".`, 'bad_request', 400);
      finalBytes = opts.bytes;
      widthPx = dims.widthPx;
      heightPx = dims.heightPx;
    }

    const sha256 = sha256Buffer(finalBytes);
    const existing = this.stickers.find((s) => s.sha256 === sha256);
    if (existing) {
      return { duplicate: true, sticker: existing };
    }

    const slug = slugifyName(opts.name ?? opts.fileName);
    const id = `${slug}-${sha256.slice(0, 8)}`;
    const storedFileName = `${id}.${fmt}`;
    await fsp.mkdir(this.assetsDir, { recursive: true });
    await fsp.writeFile(path.join(this.assetsDir, storedFileName), finalBytes);

    const nowIso = new Date().toISOString();
    const initialTags = [...new Set((opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 30);
    const initialOccasions = [...new Set((opts.occasions ?? []).filter((o) => OCCASION_SET.has(o)))].slice(0, 12);
    let sticker: ClipartSticker = {
      id,
      name: opts.name?.trim() || humanizeFilename(opts.fileName),
      description: opts.description?.trim() ?? '',
      tags: initialTags,
      occasions: initialOccasions,
      category: opts.category?.trim() || 'icon',
      style: opts.style?.trim() || (fmt === 'svg' ? 'vector' : 'raster'),
      pack: opts.pack?.trim() || 'imported',
      aspect: Math.round((widthPx / Math.max(1, heightPx)) * 1000) / 1000,
      defaultSize: opts.defaultSize ?? 'small',
      source: opts.source?.trim() || 'upload',
      license: opts.license?.trim() || 'User Imported',
      attribution: opts.attribution?.trim() ?? '',
      sha256,
      format: fmt,
      size: finalBytes.byteLength,
      widthPx,
      heightPx,
      fileName: storedFileName,
      ...(opts.aiModel ? { aiModel: opts.aiModel.slice(0, 160) } : {}),
      ...(opts.aiPrompt ? { aiPrompt: opts.aiPrompt.slice(0, 1000) } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    let autoTagModel: string | null = null;
    if (opts.autoTagger) {
      try {
        const tagged = await opts.autoTagger({ sticker, bytes: finalBytes });
        if (tagged) {
          autoTagModel = tagged.modelUsed ?? null;
          const validOccasions = (tagged.occasions ?? []).filter((o): o is StickerOccasion => OCCASION_SET.has(o));
          const mergedTags = opts.mergeAutoTag
            ? [
                ...new Set([
                  ...sticker.tags,
                  ...(tagged.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
                ]),
              ].slice(0, 30)
            : tagged.tags?.length
              ? [...new Set(tagged.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 30)
              : sticker.tags;
          const mergedOccasions = opts.mergeAutoTag
            ? [...new Set([...sticker.occasions, ...validOccasions])].slice(0, 12)
            : validOccasions.length
              ? [...new Set(validOccasions)].slice(0, 12)
              : sticker.occasions;
          sticker = {
            ...sticker,
            ...(tagged.name?.trim() && (!opts.mergeAutoTag || !opts.name?.trim())
              ? { name: tagged.name.trim().slice(0, 160) }
              : {}),
            ...(tagged.description?.trim() ? { description: tagged.description.trim().slice(0, 500) } : {}),
            tags: mergedTags,
            occasions: mergedOccasions,
            ...(tagged.category?.trim() ? { category: tagged.category.trim().slice(0, 60) } : {}),
            aiTagged: true,
            ...(autoTagModel && !sticker.aiModel ? { aiModel: autoTagModel } : {}),
          };
        }
      } catch (err) {
        this.logger?.warn({ id, err: err instanceof Error ? err.message : String(err) }, 'sticker auto-tag failed');
      }
    }

    this.stickers.push(sticker);
    await this.atomicWriteJson(this.catalogPath, this.stickers);
    return { duplicate: false, sticker, autoTagModel };
  }

  /**
   * Public locked helper for single-sticker ingestion (used by Iconify/Openclipart
   * downloads and AI sticker generation).
   */
  async ingestSticker(
    opts: Parameters<ClipartService['ingestSingleValidatedAsset']>[0],
  ): Promise<{ duplicate: boolean; sticker: ClipartSticker; autoTagModel?: string | null }> {
    await this.ensureInitialized();
    return this.withWriteLock(() => this.ingestSingleValidatedAsset(opts));
  }

  async importFiles(
    files: ReadonlyArray<{
      fileName: string;
      bytes: Buffer;
      name?: string;
      description?: string;
      tags?: string[];
      occasions?: StickerOccasion[];
      category?: string;
      pack?: string;
      source?: string;
      license?: string;
      attribution?: string;
    }>,
    opts?: { autoTagger?: StickerAutoTagger | null },
  ): Promise<ClipartImportResponse> {
    await this.ensureInitialized();
    const imported: ClipartSticker[] = [];
    const errors: string[] = [];
    let skippedDuplicates = 0;
    let autoTagModel: string | null = null;

    await this.withWriteLock(async () => {
      for (const file of files) {
        try {
          const res = await this.ingestSingleValidatedAsset({
            ...file,
            autoTagger: opts?.autoTagger,
          });
          if (res.duplicate) {
            skippedDuplicates += 1;
          } else {
            imported.push(res.sticker);
            if (res.autoTagModel) autoTagModel = res.autoTagModel;
          }
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    });

    return {
      imported,
      skippedDuplicates,
      errors,
      ...(autoTagModel ? { autoTagModel } : {}),
    };
  }

  async importZip(
    zipBytes: Buffer,
    opts?: { pack?: string; license?: string; attribution?: string; autoTagger?: StickerAutoTagger | null },
  ): Promise<ClipartImportResponse> {
    await this.ensureInitialized();
    if (zipBytes.byteLength > MAX_CLIPART_ZIP_BYTES) {
      throw new ClipartError(`Zip pack exceeds maximum size (${MAX_CLIPART_ZIP_BYTES} bytes).`, 'too_large', 413);
    }
    let totalBytes = 0;
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(new Uint8Array(zipBytes), {
        filter: (file) => {
          const lower = file.name.toLowerCase();
          if (file.name.endsWith('/') || file.name.includes('__MACOSX')) return false;
          if (!lower.endsWith('.svg') && !lower.endsWith('.png') && !lower.endsWith('.webp')) return false;
          totalBytes += file.originalSize;
          return totalBytes <= MAX_ZIP_DECOMPRESSED_BYTES;
        },
      });
    } catch (err) {
      throw new ClipartError(`Invalid zip archive: ${err instanceof Error ? err.message : String(err)}`, 'bad_request', 400);
    }

    if (totalBytes > MAX_ZIP_DECOMPRESSED_BYTES) {
      throw new ClipartError('Decompressed zip size exceeds allowed limit.', 'too_large', 413);
    }

    const keys = Object.keys(entries).slice(0, MAX_ZIP_ENTRIES);
    const files = keys.map((k) => ({
      fileName: path.basename(k),
      bytes: Buffer.from(entries[k]!),
      pack: opts?.pack ?? 'zip-pack',
      source: 'zip-import',
      license: opts?.license ?? 'Pack Import',
      attribution: opts?.attribution ?? '',
    }));

    return this.importFiles(files, { autoTagger: opts?.autoTagger });
  }

  async importFromPdf(
    pdfBytes: Buffer,
    opts?: {
      pack?: string;
      source?: string;
      license?: string;
      attribution?: string;
      maxPages?: number;
      maxImages?: number;
      autoTagger?: StickerAutoTagger | null;
    },
  ): Promise<ClipartImportResponse> {
    await this.ensureInitialized();
    if (pdfBytes.byteLength > MAX_CLIPART_PDF_BYTES) {
      throw new ClipartError(`PDF exceeds maximum size (${MAX_CLIPART_PDF_BYTES} bytes).`, 'too_large', 413);
    }
    await fsp.mkdir(this.stagingDir, { recursive: true });
    const tmpPdf = path.join(this.stagingDir, `extract.${process.pid}.${Date.now()}.pdf`);
    await fsp.writeFile(tmpPdf, pdfBytes);

    try {
      const extracted = await extractPdfImages(tmpPdf, {
        maxImages: opts?.maxImages ?? 250,
        maxDimPx: 512,
        maxPages: opts?.maxPages ?? 50,
      });
      if (!extracted.ok) {
        throw new ClipartError(extracted.error, 'bad_request', 400);
      }

      const files = extracted.images.map((item, idx) => ({
        fileName: `pdf-p${item.page}-${idx + 1}.png`,
        bytes: Buffer.from(item.pngBase64, 'base64'),
        name: `PDF Sticker p.${item.page} #${idx + 1}`,
        pack: opts?.pack ?? 'pdf-extracted',
        source: opts?.source ?? 'pdf-extract',
        license: opts?.license ?? 'Extracted from PDF',
        attribution: opts?.attribution ?? '',
      }));

      const res = await this.importFiles(files, { autoTagger: opts?.autoTagger });
      return {
        ...res,
        extractedFromPdf: {
          totalImages: extracted.totalImages,
          withAlphaCount: extracted.withAlphaCount,
          deduplicatedCount: extracted.deduplicatedCount,
        },
      };
    } finally {
      await fsp.rm(tmpPdf, { force: true }).catch(() => undefined);
    }
  }

  async runAutoTag(id: string, autoTagger: StickerAutoTagger): Promise<ClipartSticker> {
    const { sticker, bytes } = await this.readStickerAsset(id);
    const res = await autoTagger({ sticker, bytes });
    if (!res) {
      throw new ClipartError('AI auto-tagging returned no metadata.', 'bad_request', 400);
    }
    return this.withWriteLock(async () => {
      const idx = this.stickers.findIndex((s) => s.id === id);
      if (idx < 0) throw new ClipartError(`Sticker not found: ${id}`, 'not_found', 404);
      const prev = this.stickers[idx]!;
      const validOccasions = (res.occasions ?? []).filter((o): o is StickerOccasion => OCCASION_SET.has(o));
      const next: ClipartSticker = {
        ...prev,
        ...(res.name?.trim() ? { name: res.name.trim().slice(0, 160) } : {}),
        ...(res.description?.trim() ? { description: res.description.trim().slice(0, 500) } : {}),
        ...(res.tags?.length ? { tags: [...new Set(res.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 30) } : {}),
        ...(validOccasions.length ? { occasions: [...new Set(validOccasions)].slice(0, 12) } : {}),
        ...(res.category?.trim() ? { category: res.category.trim().slice(0, 60) } : {}),
        aiTagged: true,
        ...(res.modelUsed ? { aiModel: res.modelUsed } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.stickers[idx] = next;
      await this.atomicWriteJson(this.catalogPath, this.stickers);
      return next;
    });
  }

  /**
   * Copies a library sticker into `<vault>/Assets/clipart/`, deduplicating by
   * SHA-256 across all existing files in `Assets/clipart/`. Uses `DocWorkspaceService`
   * with `actor` so agent placements participate in "Undo this turn".
   */
  async stageStickerInVault(
    vaultId: string,
    stickerId: string,
    opts?: { actor?: DocMutationActor; embedWidth?: number; skipSyncLock?: boolean },
  ): Promise<StageStickerInVaultResponse> {
    if (!this.docWorkspaces) {
      throw new ClipartError('Document workspaces service is unavailable.', 'not_configured', 503);
    }
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(`Notes vault not found: ${vaultId}`);
    }

    const { sticker, bytes } = await this.readStickerAsset(stickerId);
    const embedWidth = opts?.embedWidth ?? 48;
    const actor: DocMutationActor = opts?.actor ?? 'user';

    const runCopy = async (): Promise<StageStickerInVaultResponse> => {
      const vaultRealPath = fs.realpathSync(ws.path);
      const clipartRelDir = 'Assets/clipart';
      const clipartAbsDir = path.join(vaultRealPath, 'Assets', 'clipart');

      // Check existing files in `<vault>/Assets/clipart/` for identical SHA-256
      if (fs.existsSync(clipartAbsDir)) {
        try {
          const dirents = fs.readdirSync(clipartAbsDir, { withFileTypes: true });
          for (const d of dirents) {
            if (d.isSymbolicLink() || !d.isFile()) continue;
            const candidateAbs = path.join(clipartAbsDir, d.name);
            const fd = openNoFollow(candidateAbs, fs.constants.O_RDONLY);
            try {
              const buf = fs.readFileSync(fd);
              if (sha256Buffer(buf) === sticker.sha256) {
                const existingRel = `${clipartRelDir}/${d.name}`;
                await this.updatePrefs({ recentId: sticker.id }).catch(() => undefined);
                return {
                  ok: true,
                  sticker,
                  assetPath: existingRel,
                  fileName: d.name,
                  sha256: sticker.sha256,
                  deduplicated: true,
                  embedText: `![[${d.name}|${embedWidth}]]`,
                };
              }
            } finally {
              fs.closeSync(fd);
            }
          }
        } catch {
          // Proceed to write new copy
        }
      }

      const baseSlug = slugifyName(sticker.name || sticker.id);
      const ext = sticker.format;
      let targetFileName = `${baseSlug}.${ext}`;
      const primaryRel = `${clipartRelDir}/${targetFileName}`;
      const primaryResolved = this.docWorkspaces!.resolveCreatablePath(vaultId, primaryRel);
      if (fs.existsSync(primaryResolved.absPath)) {
        targetFileName = `${baseSlug}-${sticker.sha256.slice(0, 8)}.${ext}`;
      }
      const targetRel = `${clipartRelDir}/${targetFileName}`;

      if (!fs.existsSync(clipartAbsDir)) {
        this.docWorkspaces!.mkdir(vaultId, clipartRelDir);
      }

      if (sticker.format === 'svg') {
        await this.docWorkspaces!.createTextFile(vaultId, targetRel, bytes.toString('utf8'), actor);
      } else {
        await this.docWorkspaces!.uploadFile(vaultId, clipartRelDir, targetFileName, [bytes], MAX_STICKER_RASTER_BYTES, {
          noOverwrite: true,
          skipExtraction: true,
          actor,
        });
      }

      await this.updatePrefs({ recentId: sticker.id }).catch(() => undefined);
      return {
        ok: true,
        sticker,
        assetPath: targetRel,
        fileName: targetFileName,
        sha256: sticker.sha256,
        deduplicated: false,
        embedText: `![[${targetFileName}|${embedWidth}]]`,
      };
    };

    if (this.notesSync && !opts?.skipSyncLock) {
      return this.notesSync.withVaultWriteLock(vaultId, runCopy);
    }
    return runCopy();
  }
}
