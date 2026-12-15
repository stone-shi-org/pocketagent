import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  collectPageObstacleRects,
  computeStickerPlacementRect,
  computeTextBoxPlacementRect,
  DEFAULT_HOLIDAY_REGIONS,
  generateUlid,
  INK_PAGE_SCHEMA_VERSION,
  MAX_IMAGE_BYTES,
  STICKER_OCCASIONS,
  STICKER_STYLE_PRESETS,
  type DocWorkspace,
  type InkNotebookLayoutRegion,
  type InkNotebookPageData,
  type InkNotebookPageKind,
  type InkNotebookRectPt,
  type InkNotebookSticker,
  type InkNotebookTextBox,
  type PromptImage,
  type StickerOccasion,
  type StickerPlacementAnchor,
  type StickerPlacementSize,
  type StickerStylePreset,
} from '@pocketagent/protocol';
import {
  GENERATED_IMAGE_ASPECT_RATIOS,
  MAX_GENERATED_IMAGE_BYTES,
  detectRasterImageFormat,
  type ClipartGenerateService,
  type GeneratedImageAspectRatio,
} from '../clipart/generate.js';
import type { ClipartService, StickerAutoTagger } from '../clipart/index.js';
import type { DocWorkspaceService, DocMutationActor } from '../doc-workspaces/index.js';
import { listHolidays } from '../notes/holidays.js';
import type { NotesInkNotebookService } from '../notes/ink-notebooks.js';
import {
  RENDER_INK_PAGE_DEFAULT_MAX_DIM_PX,
  RENDER_INK_PAGE_MAX_DIM_PX,
  RENDER_INK_PAGE_MIN_DIM_PX,
  renderInkNotebookPagePng,
} from '../notes/ink-rasterizer.js';
import type { NotesVaultConfigService } from '../notes/vault-config.js';

/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Pocket Agent tool handlers, batched
 * approval preview builders, and free-space placement resolution for:
 * - `search_stickers` (read-only)
 * - `list_holidays` (read-only)
 * - `get_planner_layout` (read-only)
 * - `place_stickers` (mutating, batched approval with page preview, undoable)
 * - `add_notebook_text_box` (mutating, approval with page preview, undoable)
 */

export interface InkToolVaultDeps {
  workspacePath?: string;
  docWorkspacePath?: string | null;
  docWorkspaces?: DocWorkspaceService;
  docWorkspaceId?: string | null;
  notesInkNotebooks?: NotesInkNotebookService;
  notesVaultConfig?: NotesVaultConfigService;
  clipart?: ClipartService;
  clipartGenerate?: ClipartGenerateService;
  stickerAutoTagger?: StickerAutoTagger | null;
  plannerChatId?: string | null;
  plannerTurnId?: string | null;
  plannerToolUseId?: string | null;
}

export interface NotebookPreviewPageInfo {
  page: number;
  pageKey?: string;
  widthPt: number;
  heightPt: number;
  date: string | null;
  view: string | null;
  regions: Array<{
    id: string;
    kind: string;
    date?: string;
    time?: string;
    label?: string;
    rect: InkNotebookRectPt;
    labelRect?: InkNotebookRectPt;
  }>;
  existingStickers: Array<{ xPt: number; yPt: number; widthPt: number; heightPt: number; name?: string }>;
  existingTextBoxes: Array<{ xPt: number; yPt: number; widthPt: number; heightPt: number; text: string }>;
  strokeBounds: InkNotebookRectPt[];
}

export interface NotebookStickerPlacementPreviewItem {
  index: number;
  page: number;
  pageKey?: string;
  date: string | null;
  view: string | null;
  stickerId: string;
  stickerName: string;
  stickerFormat: string;
  thumbnailDataUrl: string | null;
  rect: InkNotebookRectPt;
  labelRect: InkNotebookRectPt | null;
  regionKind: string | null;
}

export type NotebookPlacementApprovalPreview =
  | {
      kind: 'place_stickers';
      vaultId: string;
      vaultName: string;
      notebookPath: string;
      pages: NotebookPreviewPageInfo[];
      placements: NotebookStickerPlacementPreviewItem[];
    }
  | {
      kind: 'add_text_box';
      vaultId: string;
      vaultName: string;
      notebookPath: string;
      pages: NotebookPreviewPageInfo[];
      textBox: {
        page: number;
        date: string | null;
        view: string | null;
        regionLabel: string | null;
        text: string;
        rect: InkNotebookRectPt;
      };
    };

function resolveNotesVault(
  deps: InkToolVaultDeps,
  rawVaultArg: unknown,
): { ok: true; vault: DocWorkspace } | { ok: false; error: string } {
  if (!deps.docWorkspaces) {
    return { ok: false, error: 'Document workspaces service is not available on this server.' };
  }
  const rawVault = typeof rawVaultArg === 'string' && rawVaultArg.trim() ? rawVaultArg.trim() : null;
  if (rawVault) {
    if (rawVault === '*') {
      return { ok: false, error: 'A specific vault name or id is required ("*" wildcard is not allowed).' };
    }
    try {
      const matches = deps.docWorkspaces.resolveNotesVaults([rawVault]);
      if (matches.length > 1) {
        return {
          ok: false,
          error: `Ambiguous Notes vault name "${rawVault}" (matches: ${matches.map((v) => v.id).join(', ')}).`,
        };
      }
      if (!matches[0]) return { ok: false, error: `Notes vault not found: "${rawVault}".` };
      return { ok: true, vault: matches[0] };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
  if (deps.docWorkspaceId) {
    const attached = deps.docWorkspaces.get(deps.docWorkspaceId);
    if (attached?.kind === 'notes') return { ok: true, vault: attached };
  }
  const allVaults = deps.docWorkspaces.list('notes');
  if (allVaults.length === 1) return { ok: true, vault: allVaults[0]! };
  if (allVaults.length === 0) return { ok: false, error: 'No Notes vaults are registered on this host.' };
  return {
    ok: false,
    error: `Multiple Notes vaults are registered (${allVaults.map((v) => `"${v.name}"`).join(', ')}). Pass \`vault\` to specify which vault to use.`,
  };
}

function buildAgentActor(deps: InkToolVaultDeps): DocMutationActor {
  return {
    kind: 'agent',
    chatId: deps.plannerChatId ?? null,
    turnId: deps.plannerTurnId ?? null,
    toolUseId: deps.plannerToolUseId ?? null,
  };
}

const VALID_OCCASIONS = new Set<string>(STICKER_OCCASIONS);

export async function executeSearchStickersTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  if (!deps.clipart) {
    return { content: 'Shared clipart library is not available on this server.', isError: true };
  }
  const query = typeof args.query === 'string' ? args.query.trim() : undefined;
  const occasionRaw = typeof args.occasion === 'string' ? args.occasion.trim() : undefined;
  if (occasionRaw && !VALID_OCCASIONS.has(occasionRaw)) {
    return {
      content: `Unknown occasion "${occasionRaw}". Valid occasions: ${STICKER_OCCASIONS.join(', ')}`,
      isError: true,
    };
  }
  const category = typeof args.category === 'string' ? args.category.trim() : undefined;
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
      : 20;

  const list = await deps.clipart.list({
    ...(query ? { q: query } : {}),
    ...(occasionRaw ? { occasion: occasionRaw as StickerOccasion } : {}),
    ...(category ? { category } : {}),
    limit,
  });

  const stickersOut = await Promise.all(
    list.stickers.map(async (s, idx) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      tags: s.tags,
      occasions: s.occasions,
      category: s.category,
      format: s.format,
      aspect: s.aspect,
      defaultSize: s.defaultSize,
      license: s.license,
      ...(idx < 8 ? { thumbnailDataUrl: await deps.clipart!.getThumbnailDataUrl(s.id) } : {}),
    })),
  );

  return {
    content: JSON.stringify({
      total: list.total,
      returned: stickersOut.length,
      occasionsVocabulary: list.occasions,
      stickers: stickersOut,
    }),
  };
}

export async function executeListHolidaysTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  const yearRaw = typeof args.year === 'number' ? Math.trunc(args.year) : Number(args.year);
  if (!Number.isInteger(yearRaw) || yearRaw < 1900 || yearRaw > 2100) {
    return { content: 'Parameter `year` must be an integer between 1900 and 2100.', isError: true };
  }

  let regions: string[] | undefined;
  if (Array.isArray(args.regions)) {
    regions = args.regions.filter((r): r is string => typeof r === 'string' && r.trim().length > 0);
  } else if (typeof args.regions === 'string' && args.regions.trim()) {
    regions = args.regions
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  let includeObservances =
    typeof args.includeObservances === 'boolean' ? args.includeObservances : true;

  if (!regions || regions.length === 0) {
    const resolvedVault = resolveNotesVault(deps, args.vault);
    if (resolvedVault.ok && deps.notesVaultConfig) {
      try {
        const cfg = deps.notesVaultConfig.getConfig(resolvedVault.vault.id);
        if (cfg.config.holidays?.regions && cfg.config.holidays.regions.length > 0) {
          regions = cfg.config.holidays.regions;
        }
        if (args.includeObservances === undefined && cfg.config.holidays?.includeObservances !== undefined) {
          includeObservances = cfg.config.holidays.includeObservances;
        }
      } catch {
        // Fallback to default regions
      }
    }
  }

  const res = listHolidays({
    year: yearRaw,
    regions: regions && regions.length > 0 ? regions : [...DEFAULT_HOLIDAY_REGIONS],
    includeObservances,
  });

  return { content: JSON.stringify(res) };
}

export async function executeGetPlannerLayoutTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  if (!deps.notesInkNotebooks) {
    return { content: 'Ink notebook service is not available on this server.', isError: true };
  }
  const resolvedVault = resolveNotesVault(deps, args.vault);
  if (!resolvedVault.ok) return { content: resolvedVault.error, isError: true };

  const notebook = typeof args.notebook === 'string' ? args.notebook.trim() : '';
  if (!notebook) return { content: 'Parameter `notebook` is required.', isError: true };

  const page = typeof args.page === 'number' && Number.isInteger(args.page) ? args.page : undefined;
  const pageKey = typeof args.pageKey === 'string' && args.pageKey.trim() ? args.pageKey.trim() : undefined;
  const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined;
  const view =
    args.view === 'day' || args.view === 'week' || args.view === 'month' || args.view === 'year' || args.view === 'other'
      ? (args.view as InkNotebookPageKind)
      : undefined;

  if (page === undefined && !pageKey && !date) {
    return { content: 'Provide either `page`, `pageKey`, or `date` to inspect planner layout.', isError: true };
  }

  try {
    const layout = await deps.notesInkNotebooks.getNotebookLayout(resolvedVault.vault.id, notebook, {
      ...(page !== undefined ? { page } : {}),
      ...(pageKey ? { pageKey } : {}),
      ...(date ? { date } : {}),
      ...(view ? { view } : {}),
    });
    const matchingRegion = date
      ? layout.regions.find((r) => r.date === date) ?? null
      : null;
    return {
      content: JSON.stringify({
        vault: resolvedVault.vault.name,
        ...layout,
        ...(matchingRegion ? { matchingRegion } : {}),
      }),
    };
  } catch (err) {
    return { content: (err as Error).message, isError: true };
  }
}

export interface PreparedPlaceStickers {
  ok: true;
  vault: DocWorkspace;
  notebookPath: string;
  preview: NotebookPlacementApprovalPreview & { kind: 'place_stickers' };
  resolvedPlacements: Array<{
    index: number;
    page: number;
    pageKey?: string;
    widthPt: number;
    heightPt: number;
    stickerId: string;
    stickerName: string;
    rect: InkNotebookRectPt;
  }>;
}

export async function preparePlaceStickersApproval(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<PreparedPlaceStickers | { ok: false; error: string }> {
  if (!deps.notesInkNotebooks || !deps.clipart) {
    return { ok: false, error: 'Ink notebooks or clipart library service is not available.' };
  }
  const resolvedVault = resolveNotesVault(deps, args.vault);
  if (!resolvedVault.ok) return { ok: false, error: resolvedVault.error };

  const notebookRaw = typeof args.notebook === 'string' ? args.notebook.trim() : '';
  if (!notebookRaw) return { ok: false, error: 'Parameter `notebook` is required.' };
  if (!Array.isArray(args.placements) || args.placements.length === 0) {
    return { ok: false, error: 'Parameter `placements` must be a non-empty array.' };
  }
  if (args.placements.length > 100) {
    return { ok: false, error: 'A single batch cannot place more than 100 stickers.' };
  }

  const vault = resolvedVault.vault;
  const pageLayoutCache = new Map<
    string,
    Awaited<ReturnType<NotesInkNotebookService['resolveNotebookPageForDate']>>
  >();
  const pageDataCache = new Map<string, InkNotebookPageData | null>();
  const pageObstacles = new Map<string, InkNotebookRectPt[]>();
  const thumbCache = new Map<string, string | null>();

  const previewPlacements: NotebookStickerPlacementPreviewItem[] = [];
  const resolvedPlacements: PreparedPlaceStickers['resolvedPlacements'] = [];
  let canonicalNotebookPath = notebookRaw;

  for (let i = 0; i < args.placements.length; i++) {
    const rawP = args.placements[i];
    if (!rawP || typeof rawP !== 'object' || Array.isArray(rawP)) {
      return { ok: false, error: `Placement at index ${i} must be an object.` };
    }
    const p = rawP as Record<string, unknown>;
    const stickerId = typeof p.stickerId === 'string' ? p.stickerId.trim() : '';
    if (!stickerId) {
      return { ok: false, error: `Placement at index ${i} is missing stickerId.` };
    }
    const sticker = await deps.clipart.getSticker(stickerId);
    if (!sticker) {
      return { ok: false, error: `Sticker not found in library: "${stickerId}".` };
    }

    const pageArg = typeof p.page === 'number' && Number.isInteger(p.page) ? p.page : undefined;
    const pageKeyArg = typeof p.pageKey === 'string' && p.pageKey.trim() ? p.pageKey.trim() : undefined;
    const dateArg = typeof p.date === 'string' && p.date.trim() ? p.date.trim() : undefined;
    const viewArg =
      p.view === 'day' || p.view === 'week' || p.view === 'month' || p.view === 'year' || p.view === 'other'
        ? (p.view as InkNotebookPageKind)
        : undefined;
    if (pageArg === undefined && !pageKeyArg && !dateArg) {
      return { ok: false, error: `Placement at index ${i} must provide either \`date\` or \`page\`.` };
    }

    let layout: Awaited<ReturnType<NotesInkNotebookService['resolveNotebookPageForDate']>>;
    try {
      layout = await deps.notesInkNotebooks.resolveNotebookPageForDate(vault.id, notebookRaw, {
        ...(pageArg !== undefined ? { page: pageArg } : {}),
        ...(pageKeyArg ? { pageKey: pageKeyArg } : {}),
        ...(dateArg ? { date: dateArg } : {}),
        ...(viewArg ? { view: viewArg } : {}),
      });
    } catch (err) {
      return { ok: false, error: `Placement ${i}: ${(err as Error).message}` };
    }

    canonicalNotebookPath = layout.notebookPath;
    const cacheKey = layout.pageKey ?? String(layout.page);
    pageLayoutCache.set(cacheKey, layout);

    if (!pageDataCache.has(cacheKey)) {
      const readRes = await deps.notesInkNotebooks.readPage(
        vault.id,
        layout.notebookPath,
        layout.page,
        layout.pageKey,
      );
      if (readRes.state === 'invalid') {
        return { ok: false, error: `Page ${layout.pageKey ?? layout.page} JSON is invalid and cannot be modified.` };
      }
      pageDataCache.set(cacheKey, readRes.data);
      pageObstacles.set(cacheKey, collectPageObstacleRects(readRes.data));
    }

    // Resolve target region inside page
    let targetRegion: InkNotebookLayoutRegion | null = null;
    if (dateArg) {
      targetRegion =
        layout.regions.find((r) => r.kind === 'day-cell' && r.date === dateArg) ??
        layout.regions.find((r) => r.date === dateArg) ??
        layout.regions.find((r) => r.kind === 'month-block' && r.date === dateArg.slice(0, 7)) ??
        null;
    } else if (layout.regions.length > 0) {
      targetRegion = layout.regions[0] ?? null;
    }

    const cellRect: InkNotebookRectPt = targetRegion?.rect ?? {
      xPt: Math.min(48, layout.widthPt * 0.06),
      yPt: Math.min(48, layout.heightPt * 0.06),
      widthPt: Math.max(40, layout.widthPt - Math.min(96, layout.widthPt * 0.12)),
      heightPt: Math.max(40, layout.heightPt - Math.min(96, layout.heightPt * 0.12)),
    };

    const anchor: StickerPlacementAnchor =
      p.anchor === 'corner' || p.anchor === 'beside-number' ? p.anchor : 'auto';
    const size: StickerPlacementSize =
      p.size === 'small' || p.size === 'medium' ? p.size : 'auto';

    const obstacles = pageObstacles.get(cacheKey)!;
    const placedRect = computeStickerPlacementRect({
      cellRect,
      labelRect: targetRegion?.labelRect ?? null,
      obstacles,
      stickerAspect: sticker.aspect,
      anchor,
      size,
    });
    obstacles.push(placedRect);

    let thumb = thumbCache.get(sticker.id);
    if (thumb === undefined) {
      thumb = await deps.clipart.getThumbnailDataUrl(sticker.id);
      thumbCache.set(sticker.id, thumb);
    }

    previewPlacements.push({
      index: i,
      page: layout.page,
      ...(layout.pageKey ? { pageKey: layout.pageKey } : {}),
      date: dateArg ?? layout.pageDate?.date ?? null,
      view: viewArg ?? layout.pageDate?.kind ?? null,
      stickerId: sticker.id,
      stickerName: sticker.name,
      stickerFormat: sticker.format,
      thumbnailDataUrl: thumb,
      rect: placedRect,
      labelRect: targetRegion?.labelRect ?? null,
      regionKind: targetRegion?.kind ?? null,
    });

    resolvedPlacements.push({
      index: i,
      page: layout.page,
      ...(layout.pageKey ? { pageKey: layout.pageKey } : {}),
      widthPt: layout.widthPt,
      heightPt: layout.heightPt,
      stickerId: sticker.id,
      stickerName: sticker.name,
      rect: placedRect,
    });
  }

  const pages: NotebookPreviewPageInfo[] = [];
  for (const [cacheKey, layout] of [...pageLayoutCache.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const pData = pageDataCache.get(cacheKey);
    const strokeBounds: InkNotebookRectPt[] = [];
    for (const obs of collectPageObstacleRects(pData)) {
      strokeBounds.push(obs);
    }
    pages.push({
      page: layout.page,
      ...(layout.pageKey ? { pageKey: layout.pageKey } : {}),
      widthPt: layout.widthPt,
      heightPt: layout.heightPt,
      date: layout.pageDate?.date ?? null,
      view: layout.pageDate?.kind ?? null,
      regions: layout.regions.slice(0, 420).map((r) => ({
        id: r.id,
        kind: r.kind,
        ...(r.date ? { date: r.date } : {}),
        ...(r.time ? { time: r.time } : {}),
        ...(r.label ? { label: r.label } : {}),
        rect: r.rect,
        ...(r.labelRect ? { labelRect: r.labelRect } : {}),
      })),
      existingStickers: (pData?.stickers ?? []).map((s) => ({
        xPt: s.xPt,
        yPt: s.yPt,
        widthPt: s.widthPt,
        heightPt: s.heightPt,
        ...(s.name ? { name: s.name } : {}),
      })),
      existingTextBoxes: (pData?.textBoxes ?? []).map((tb) => ({
        xPt: tb.xPt,
        yPt: tb.yPt,
        widthPt: tb.widthPt,
        heightPt: tb.heightPt,
        text: tb.text,
      })),
      strokeBounds,
    });
  }

  return {
    ok: true,
    vault,
    notebookPath: canonicalNotebookPath,
    preview: {
      kind: 'place_stickers',
      vaultId: vault.id,
      vaultName: vault.name,
      notebookPath: canonicalNotebookPath,
      pages,
      placements: previewPlacements,
    },
    resolvedPlacements,
  };
}

export async function executePlaceStickersTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  const prep = await preparePlaceStickersApproval(deps, args);
  if (!prep.ok) return { content: prep.error, isError: true };

  const selectedIndicesRaw = Array.isArray(args._approvedPlacementIndices)
    ? new Set(
        args._approvedPlacementIndices.filter((n): n is number => typeof n === 'number' && Number.isInteger(n)),
      )
    : null;

  const chosen = selectedIndicesRaw
    ? prep.resolvedPlacements.filter((p) => selectedIndicesRaw.has(p.index))
    : prep.resolvedPlacements;

  if (chosen.length === 0) {
    return { content: 'No sticker placements were selected in the approval decision; notebook unchanged.' };
  }

  const actor = buildAgentActor(deps);
  const stagedByStickerId = new Map<string, Awaited<ReturnType<ClipartService['stageStickerInVault']>>>();

  for (const p of chosen) {
    if (!stagedByStickerId.has(p.stickerId)) {
      const staged = await deps.clipart!.stageStickerInVault(prep.vault.id, p.stickerId, { actor });
      stagedByStickerId.set(p.stickerId, staged);
    }
  }

  const byPageKey = new Map<string, { page: number; pageKey?: string; items: typeof chosen }>();
  for (const p of chosen) {
    const key = p.pageKey ?? String(p.page);
    const bucket = byPageKey.get(key) ?? { page: p.page, ...(p.pageKey ? { pageKey: p.pageKey } : {}), items: [] };
    bucket.items.push(p);
    byPageKey.set(key, bucket);
  }

  const nowIso = new Date().toISOString();
  const placedSummary: Array<{ page: number; pageKey?: string; stickerId: string; assetPath: string; rect: InkNotebookRectPt }> = [];

  for (const bucket of byPageKey.values()) {
    const pageNum = bucket.page;
    const list = bucket.items;
    const readRes = await deps.notesInkNotebooks!.readPage(
      prep.vault.id,
      prep.notebookPath,
      pageNum,
      bucket.pageKey,
    );
    if (readRes.state === 'invalid') {
      return { content: `Cannot modify page ${bucket.pageKey ?? pageNum}: existing page JSON is invalid.`, isError: true };
    }
    const existingData: InkNotebookPageData = readRes.data ?? {
      version: INK_PAGE_SCHEMA_VERSION,
      page: pageNum,
      ...(bucket.pageKey ? { pageKey: bucket.pageKey } : {}),
      widthPt: list[0]!.widthPt,
      heightPt: list[0]!.heightPt,
      strokes: [],
      updatedAt: nowIso,
    };

    const nextStickers: InkNotebookSticker[] = [...(existingData.stickers ?? [])];
    for (const item of list) {
      const staged = stagedByStickerId.get(item.stickerId)!;
      nextStickers.push({
        id: `stk_${generateUlid()}`,
        stickerId: item.stickerId,
        assetPath: staged.assetPath,
        name: item.stickerName,
        sha256: staged.sha256,
        xPt: item.rect.xPt,
        yPt: item.rect.yPt,
        widthPt: item.rect.widthPt,
        heightPt: item.rect.heightPt,
        rotationDeg: 0,
        opacity: 1,
        source: 'agent',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      placedSummary.push({
        page: pageNum,
        ...(bucket.pageKey ? { pageKey: bucket.pageKey } : {}),
        stickerId: item.stickerId,
        assetPath: staged.assetPath,
        rect: item.rect,
      });
    }

    await deps.notesInkNotebooks!.savePage(
      prep.vault.id,
      {
        path: prep.notebookPath,
        page: pageNum,
        ...(bucket.pageKey ? { pageKey: bucket.pageKey } : {}),
        baseVersion: readRes.version,
        data: {
          ...existingData,
          stickers: nextStickers,
          updatedAt: nowIso,
        },
      },
      actor,
    );
  }

  return {
    content: JSON.stringify({
      ok: true,
      notebookPath: prep.notebookPath,
      placedCount: placedSummary.length,
      pagesUpdated: [...byPageKey.values()].map((b) => b.page).sort((a, b) => a - b),
      pageKeysUpdated: [...byPageKey.values()].map((b) => b.pageKey ?? String(b.page)).sort(),
      placements: placedSummary,
    }),
  };
}

export interface PreparedAddNotebookTextBox {
  ok: true;
  vault: DocWorkspace;
  notebookPath: string;
  page: number;
  pageKey?: string;
  widthPt: number;
  heightPt: number;
  text: string;
  rect: InkNotebookRectPt;
  preview: NotebookPlacementApprovalPreview & { kind: 'add_text_box' };
}

export async function prepareAddNotebookTextBoxApproval(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<PreparedAddNotebookTextBox | { ok: false; error: string }> {
  if (!deps.notesInkNotebooks) {
    return { ok: false, error: 'Ink notebooks service is not available.' };
  }
  const resolvedVault = resolveNotesVault(deps, args.vault);
  if (!resolvedVault.ok) return { ok: false, error: resolvedVault.error };

  const notebookRaw = typeof args.notebook === 'string' ? args.notebook.trim() : '';
  if (!notebookRaw) return { ok: false, error: 'Parameter `notebook` is required.' };
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (!text) return { ok: false, error: 'Parameter `text` must be non-empty.' };
  if (text.length > 8_000) return { ok: false, error: 'Text box content exceeds 8,000 characters.' };

  const pageArg = typeof args.page === 'number' && Number.isInteger(args.page) ? args.page : undefined;
  const dateArg = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined;
  const viewArg =
    args.view === 'day' || args.view === 'week' || args.view === 'month' || args.view === 'year' || args.view === 'other'
      ? (args.view as InkNotebookPageKind)
      : undefined;
  const regionQuery = typeof args.region === 'string' && args.region.trim() ? args.region.trim().toLowerCase() : null;

  if (pageArg === undefined && !dateArg) {
    return { ok: false, error: 'Provide either `date` or `page` to place a text box.' };
  }

  let layout: Awaited<ReturnType<NotesInkNotebookService['resolveNotebookPageForDate']>>;
  try {
    layout = await deps.notesInkNotebooks.resolveNotebookPageForDate(resolvedVault.vault.id, notebookRaw, {
      ...(pageArg !== undefined ? { page: pageArg } : {}),
      ...(dateArg ? { date: dateArg } : {}),
      ...(viewArg ? { view: viewArg } : {}),
    });
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  const readRes = await deps.notesInkNotebooks.readPage(
    resolvedVault.vault.id,
    layout.notebookPath,
    layout.page,
    layout.pageKey,
  );
  if (readRes.state === 'invalid') {
    return { ok: false, error: `Page ${layout.pageKey ?? layout.page} JSON is invalid and cannot be modified.` };
  }

  let targetRegion: InkNotebookLayoutRegion | null = null;
  if (regionQuery) {
    targetRegion =
      layout.regions.find(
        (r) =>
          (r.label && r.label.toLowerCase().includes(regionQuery)) ||
          (r.time && r.time.toLowerCase().includes(regionQuery)),
      ) ?? null;
  }
  if (!targetRegion && dateArg) {
    targetRegion =
      layout.regions.find((r) => r.kind === 'day-cell' && r.date === dateArg) ??
      layout.regions.find((r) => r.date === dateArg) ??
      null;
  }

  const cellRect: InkNotebookRectPt = targetRegion?.rect ?? {
    xPt: Math.min(48, layout.widthPt * 0.08),
    yPt: Math.min(96, layout.heightPt * 0.12),
    widthPt: Math.max(120, layout.widthPt - Math.min(96, layout.widthPt * 0.16)),
    heightPt: Math.max(80, layout.heightPt - Math.min(140, layout.heightPt * 0.2)),
  };

  const obstacles = collectPageObstacleRects(readRes.data);
  const rect = computeTextBoxPlacementRect({
    cellRect,
    labelRect: targetRegion?.labelRect ?? null,
    obstacles,
  });

  const pagePreview: NotebookPreviewPageInfo = {
    page: layout.page,
    widthPt: layout.widthPt,
    heightPt: layout.heightPt,
    date: layout.pageDate?.date ?? null,
    view: layout.pageDate?.kind ?? null,
    regions: layout.regions.slice(0, 200).map((r) => ({
      id: r.id,
      kind: r.kind,
      ...(r.date ? { date: r.date } : {}),
      ...(r.time ? { time: r.time } : {}),
      ...(r.label ? { label: r.label } : {}),
      rect: r.rect,
      ...(r.labelRect ? { labelRect: r.labelRect } : {}),
    })),
    existingStickers: (readRes.data?.stickers ?? []).map((s) => ({
      xPt: s.xPt,
      yPt: s.yPt,
      widthPt: s.widthPt,
      heightPt: s.heightPt,
      ...(s.name ? { name: s.name } : {}),
    })),
    existingTextBoxes: (readRes.data?.textBoxes ?? []).map((tb) => ({
      xPt: tb.xPt,
      yPt: tb.yPt,
      widthPt: tb.widthPt,
      heightPt: tb.heightPt,
      text: tb.text,
    })),
    strokeBounds: obstacles,
  };

  return {
    ok: true,
    vault: resolvedVault.vault,
    notebookPath: layout.notebookPath,
    page: layout.page,
    ...(layout.pageKey ? { pageKey: layout.pageKey } : {}),
    widthPt: layout.widthPt,
    heightPt: layout.heightPt,
    text,
    rect,
    preview: {
      kind: 'add_text_box',
      vaultId: resolvedVault.vault.id,
      vaultName: resolvedVault.vault.name,
      notebookPath: layout.notebookPath,
      pages: [pagePreview],
      textBox: {
        page: layout.page,
        date: dateArg ?? layout.pageDate?.date ?? null,
        view: viewArg ?? layout.pageDate?.kind ?? null,
        regionLabel: targetRegion?.label ?? targetRegion?.time ?? null,
        text,
        rect,
      },
    },
  };
}

export async function executeAddNotebookTextBoxTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  const prep = await prepareAddNotebookTextBoxApproval(deps, args);
  if (!prep.ok) return { content: prep.error, isError: true };

  const actor = buildAgentActor(deps);
  const readRes = await deps.notesInkNotebooks!.readPage(
    prep.vault.id,
    prep.notebookPath,
    prep.page,
    prep.pageKey,
  );
  if (readRes.state === 'invalid') {
    return { content: `Cannot modify page ${prep.pageKey ?? prep.page}: existing page JSON is invalid.`, isError: true };
  }

  const nowIso = new Date().toISOString();
  const existingData: InkNotebookPageData = readRes.data ?? {
    version: INK_PAGE_SCHEMA_VERSION,
    page: prep.page,
    ...(prep.pageKey ? { pageKey: prep.pageKey } : {}),
    widthPt: prep.widthPt,
    heightPt: prep.heightPt,
    strokes: [],
    updatedAt: nowIso,
  };

  const newBox: InkNotebookTextBox = {
    id: `tb_${generateUlid()}`,
    text: prep.text,
    xPt: prep.rect.xPt,
    yPt: prep.rect.yPt,
    widthPt: prep.rect.widthPt,
    heightPt: prep.rect.heightPt,
    fontSizePt: prep.rect.heightPt < 36 ? 11 : 14,
    color: '#1f2937',
    source: 'agent',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await deps.notesInkNotebooks!.savePage(
    prep.vault.id,
    {
      path: prep.notebookPath,
      page: prep.page,
      ...(prep.pageKey ? { pageKey: prep.pageKey } : {}),
      baseVersion: readRes.version,
      data: {
        ...existingData,
        textBoxes: [...(existingData.textBoxes ?? []), newBox],
        updatedAt: nowIso,
      },
    },
    actor,
  );

  return {
    content: JSON.stringify({
      ok: true,
      notebookPath: prep.notebookPath,
      page: prep.page,
      ...(prep.pageKey ? { pageKey: prep.pageKey } : {}),
      textBox: newBox,
    }),
  };
}

// ---------------------------------------------------------------------------
// PA-298: Read-only `render_ink_page` tool (background + ink + stickers + text boxes)

const MAX_STICKER_READ_BYTES = 2 * 1024 * 1024;

export type RenderInkPageToolOutput =
  | {
      ok: true;
      text: string;
      pngBase64: string;
      width: number;
      height: number;
      bytes: number;
      page: number;
      notebookPath: string;
      vaultName: string;
      date: string | null;
    }
  | { ok: false; error: string };

export async function renderInkPageForTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<RenderInkPageToolOutput> {
  if (!deps.notesInkNotebooks) {
    return { ok: false, error: 'Ink notebook service is not available on this server.' };
  }
  const resolvedVault = resolveNotesVault(deps, args.vault);
  if (!resolvedVault.ok) return { ok: false, error: resolvedVault.error };

  const notebook = typeof args.notebook === 'string' ? args.notebook.trim() : '';
  if (!notebook) return { ok: false, error: 'Parameter `notebook` is required.' };

  const page = typeof args.page === 'number' && Number.isInteger(args.page) ? args.page : undefined;
  const pageKeyArg = typeof args.pageKey === 'string' && args.pageKey.trim() ? args.pageKey.trim() : undefined;
  const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined;
  const view =
    args.view === 'day' || args.view === 'week' || args.view === 'month' || args.view === 'year' || args.view === 'other'
      ? (args.view as InkNotebookPageKind)
      : undefined;

  if (page === undefined && !pageKeyArg && !date) {
    return { ok: false, error: 'Provide either `page`, `pageKey`, or `date` to render an ink notebook page.' };
  }

  const rawMaxDim =
    typeof args.maxDimPx === 'number' && Number.isFinite(args.maxDimPx)
      ? Math.trunc(args.maxDimPx)
      : RENDER_INK_PAGE_DEFAULT_MAX_DIM_PX;
  const maxDimPx = Math.max(
    RENDER_INK_PAGE_MIN_DIM_PX,
    Math.min(RENDER_INK_PAGE_MAX_DIM_PX, rawMaxDim),
  );

  try {
    const resolved = await deps.notesInkNotebooks.resolveNotebookPageForDate(resolvedVault.vault.id, notebook, {
      ...(page !== undefined ? { page } : {}),
      ...(pageKeyArg ? { pageKey: pageKeyArg } : {}),
      ...(date ? { date } : {}),
      ...(view ? { view } : {}),
    });
    const pageRead = await deps.notesInkNotebooks.readPage(
      resolvedVault.vault.id,
      resolved.notebookPath,
      resolved.page,
      resolved.pageKey,
    );
    const pdfAbsPath = await deps.notesInkNotebooks.resolveBackgroundPdfAbsPath(
      resolvedVault.vault.id,
      resolved.notebookPath,
    );
    const templateDrawOps = pdfAbsPath
      ? null
      : await deps.notesInkNotebooks.resolveTemplateDrawOps(resolvedVault.vault.id, resolved.notebookPath, {
          page: resolved.page,
          pageKey: resolved.pageKey,
        });

    const loadStickerBytes = async (
      stk: InkNotebookSticker,
    ): Promise<{ bytes: Buffer; format: 'svg' | 'png' | 'webp' } | null> => {
      if (stk.assetPath && deps.docWorkspaces) {
        try {
          const asset = deps.docWorkspaces.resolveExistingPath(resolvedVault.vault.id, stk.assetPath);
          const st = fs.lstatSync(asset.absPath);
          if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_STICKER_READ_BYTES) {
            const bytes = await fsp.readFile(asset.absPath);
            const lower = stk.assetPath.toLowerCase();
            const format: 'svg' | 'png' | 'webp' = lower.endsWith('.svg')
              ? 'svg'
              : lower.endsWith('.webp')
                ? 'webp'
                : 'png';
            return { bytes, format };
          }
        } catch {
          // Fall back to clipart catalog asset
        }
      }
      if (deps.clipart && stk.stickerId) {
        try {
          const res = await deps.clipart.readStickerAsset(stk.stickerId);
          return { bytes: res.bytes, format: res.sticker.format };
        } catch {
          return null;
        }
      }
      return null;
    };

    const rendered = await renderInkNotebookPagePng({
      pdfAbsPath,
      page: resolved.page,
      widthPt: resolved.widthPt,
      heightPt: resolved.heightPt,
      pageData: pageRead.state === 'ok' ? pageRead.data : null,
      regions: resolved.regions,
      templateDrawOps,
      loadStickerBytes,
      maxDimPx,
    });

    const dateStr = resolved.pageDate?.date ?? null;
    const strokeCount = pageRead.data?.strokes.length ?? 0;
    const stickerCount = pageRead.data?.stickers?.length ?? 0;
    const textBoxCount = pageRead.data?.textBoxes?.length ?? 0;
    const text =
      `Rendered ink notebook page: ${resolved.notebookPath} page ${resolved.page}` +
      `${dateStr ? ` (${dateStr})` : ''}, ${rendered.width}x${rendered.height} PNG ` +
      `(${Math.max(1, Math.round(rendered.png.byteLength / 1024))} KB, ` +
      `${strokeCount} strokes, ${stickerCount} stickers, ${textBoxCount} text boxes). ` +
      `Image is ephemeral for this turn only and is never persisted to transcripts.`;

    return {
      ok: true,
      text,
      pngBase64: rendered.png.toString('base64'),
      width: rendered.width,
      height: rendered.height,
      bytes: rendered.png.byteLength,
      page: resolved.page,
      notebookPath: resolved.notebookPath,
      vaultName: resolvedVault.vault.name,
      date: dateStr,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function executeRenderInkPageTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean; image?: PromptImage; ephemeralImage?: boolean }> {
  const res = await renderInkPageForTool(deps, args);
  if (!res.ok) {
    return { content: res.error, isError: true };
  }
  return {
    content: res.text,
    image: { mediaType: 'image/png', data: res.pngBase64 },
    ephemeralImage: true,
  };
}

// ---------------------------------------------------------------------------
// PA-299: Approval-gated `generate_sticker` Pocket Agent tool

const VALID_STYLE_PRESET_SET = new Set<string>(STICKER_STYLE_PRESETS);

export interface StickerGenerateApprovalPreview {
  kind: 'generate_sticker';
  prompt: string;
  style: StickerStylePreset;
  occasions: StickerOccasion[];
  removeBackground: boolean;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export interface PreparedGenerateSticker {
  ok: true;
  prompt: string;
  style: StickerStylePreset;
  occasions: StickerOccasion[];
  removeBackground: boolean;
  preview: StickerGenerateApprovalPreview;
}

export function prepareGenerateStickerApproval(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): PreparedGenerateSticker | { ok: false; error: string } {
  if (!deps.clipartGenerate) {
    return { ok: false, error: 'AI sticker generation service is not available on this server.' };
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return { ok: false, error: 'Parameter `prompt` must be a non-empty description.' };
  }
  if (prompt.length > 600) {
    return { ok: false, error: 'Parameter `prompt` exceeds 600 characters.' };
  }
  const rawStyle = typeof args.style === 'string' ? args.style.trim() : 'flat-sticker';
  if (!VALID_STYLE_PRESET_SET.has(rawStyle)) {
    return {
      ok: false,
      error: `Unknown sticker style "${rawStyle}". Valid styles: ${STICKER_STYLE_PRESETS.join(', ')}`,
    };
  }
  const style = rawStyle as StickerStylePreset;

  const occasions: StickerOccasion[] = [];
  if (args.occasions !== undefined) {
    if (!Array.isArray(args.occasions)) {
      return { ok: false, error: 'Parameter `occasions` must be an array of occasion slugs.' };
    }
    for (const rawOcc of args.occasions) {
      if (typeof rawOcc !== 'string' || !VALID_OCCASIONS.has(rawOcc.trim())) {
        return {
          ok: false,
          error: `Unknown occasion "${String(rawOcc)}". Valid occasions: ${STICKER_OCCASIONS.join(', ')}`,
        };
      }
      const slug = rawOcc.trim() as StickerOccasion;
      if (!occasions.includes(slug)) occasions.push(slug);
    }
  }
  const removeBackground = typeof args.removeBackground === 'boolean' ? args.removeBackground : true;

  const modelDesc = deps.clipartGenerate.describeConfiguredModel();
  if (!modelDesc.configured || !modelDesc.modelLabel || !modelDesc.providerLabel) {
    return {
      ok: false,
      error:
        modelDesc.costDisclosure ||
        'No Sticker image model is configured in Settings → Providers and Models.',
    };
  }

  return {
    ok: true,
    prompt,
    style,
    occasions,
    removeBackground,
    preview: {
      kind: 'generate_sticker',
      prompt,
      style,
      occasions,
      removeBackground,
      modelLabel: modelDesc.modelLabel,
      providerLabel: modelDesc.providerLabel,
      providerBaseUrl: modelDesc.providerBaseUrl,
      costDisclosure: modelDesc.costDisclosure,
    },
  };
}

export async function executeGenerateStickerTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean }> {
  const prep = prepareGenerateStickerApproval(deps, args);
  if (!prep.ok) return { content: prep.error, isError: true };

  try {
    const res = await deps.clipartGenerate!.generateSticker(
      {
        prompt: prep.prompt,
        style: prep.style,
        ...(prep.occasions.length > 0 ? { occasions: prep.occasions } : {}),
        removeBackground: prep.removeBackground,
      },
      { autoTagger: deps.stickerAutoTagger ?? null },
    );

    const s = res.sticker;
    return {
      content: JSON.stringify({
        ok: true,
        modelLabel: res.modelLabel,
        providerLabel: res.providerLabel,
        backgroundRemoved: res.backgroundRemoved,
        sticker: {
          id: s.id,
          name: s.name,
          description: s.description,
          tags: s.tags,
          occasions: s.occasions,
          category: s.category,
          style: s.style,
          format: s.format,
          aspect: s.aspect,
          defaultSize: s.defaultSize,
          license: s.license,
          source: s.source,
          aiPrompt: s.aiPrompt,
          aiModel: s.aiModel,
        },
      }),
    };
  } catch (err) {
    return {
      content: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Approval-gated `generate_image` Pocket Agent tool (general raster images -> workspace artifacts/)

const VALID_ASPECT_RATIO_SET = new Set<string>(GENERATED_IMAGE_ASPECT_RATIOS);

export interface ImageGenerateApprovalPreview {
  kind: 'generate_image';
  prompt: string;
  aspectRatio: GeneratedImageAspectRatio;
  filename: string | null;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export interface PreparedGenerateImage {
  ok: true;
  prompt: string;
  aspectRatio: GeneratedImageAspectRatio;
  filenameSlug: string | null;
  preview: ImageGenerateApprovalPreview;
}

function sanitizeImageFilenameSlug(raw: string): string {
  const base = raw
    .trim()
    .replace(/\.(?:png|jpe?g|webp|gif|svg)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base;
}

export function prepareGenerateImageApproval(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): PreparedGenerateImage | { ok: false; error: string } {
  if (!deps.clipartGenerate) {
    return { ok: false, error: 'Image generation service is not available on this server.' };
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return { ok: false, error: 'Parameter `prompt` must be a non-empty image description.' };
  }
  if (prompt.length > 2000) {
    return { ok: false, error: 'Parameter `prompt` exceeds 2000 characters.' };
  }

  const rawRatio = typeof args.aspectRatio === 'string' ? args.aspectRatio.trim() : '1:1';
  if (!VALID_ASPECT_RATIO_SET.has(rawRatio)) {
    return {
      ok: false,
      error: `Unknown aspectRatio "${rawRatio}". Valid values: ${GENERATED_IMAGE_ASPECT_RATIOS.join(', ')}`,
    };
  }
  const aspectRatio = rawRatio as GeneratedImageAspectRatio;

  let filenameSlug: string | null = null;
  if (args.filename !== undefined && args.filename !== null && String(args.filename).trim() !== '') {
    const rawName = String(args.filename).trim();
    if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      return {
        ok: false,
        error: 'Parameter `filename` must be a plain file name without directory separators.',
      };
    }
    const slug = sanitizeImageFilenameSlug(rawName);
    if (!slug) {
      return { ok: false, error: 'Parameter `filename` contains no valid filename characters.' };
    }
    filenameSlug = slug;
  }

  const modelDesc = deps.clipartGenerate.describeImageModel();
  if (!modelDesc.configured || !modelDesc.modelLabel || !modelDesc.providerLabel) {
    return {
      ok: false,
      error:
        'No image-generation model is configured. Pick an `image`-capable model (e.g. Gemini `gemini-2.5-flash-image` / `imagen-*` or OpenAI `gpt-image-1`) in Settings → Providers and Models.',
    };
  }

  const target = modelDesc.providerBaseUrl
    ? `${modelDesc.providerLabel} (${modelDesc.providerBaseUrl})`
    : modelDesc.providerLabel;
  const costDisclosure = `Generating an image (${aspectRatio}) sends your prompt to ${target} using ${modelDesc.modelLabel}, incurs per-image provider API charges, and saves the result to workspace artifacts/.`;

  return {
    ok: true,
    prompt,
    aspectRatio,
    filenameSlug,
    preview: {
      kind: 'generate_image',
      prompt,
      aspectRatio,
      filename: filenameSlug,
      modelLabel: modelDesc.modelLabel,
      providerLabel: modelDesc.providerLabel,
      providerBaseUrl: modelDesc.providerBaseUrl,
      costDisclosure,
    },
  };
}

export async function executeGenerateImageTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean; image?: PromptImage }> {
  const prep = prepareGenerateImageApproval(deps, args);
  if (!prep.ok) return { content: prep.error, isError: true };

  const attachedDocWs =
    deps.docWorkspaceId && deps.docWorkspaces ? deps.docWorkspaces.get(deps.docWorkspaceId) : null;
  const workspaceRoot = attachedDocWs?.path ?? deps.docWorkspacePath ?? deps.workspacePath;
  if (!workspaceRoot) {
    return { content: 'No workspace directory available to save generated image.', isError: true };
  }

  try {
    const generated = await deps.clipartGenerate!.generateRawImage({
      prompt: prep.prompt,
      aspectRatio: prep.aspectRatio,
    });

    const artifactsDir = path.join(workspaceRoot, 'artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    const realRoot = await fsp.realpath(workspaceRoot);
    const realArtifacts = await fsp.realpath(artifactsDir);
    const relArtifacts = path.relative(realRoot, realArtifacts);
    if (relArtifacts.startsWith('..') || path.isAbsolute(relArtifacts)) {
      return { content: 'Refused to write outside the workspace artifacts directory.', isError: true };
    }

    const fallbackSlug =
      sanitizeImageFilenameSlug(prep.prompt.split(/\s+/).slice(0, 5).join('-')) || 'generated-image';
    const baseSlug = prep.filenameSlug ?? fallbackSlug;
    let fileName = `${baseSlug}.${generated.ext}`;
    let destPath = path.join(realArtifacts, fileName);
    if (fs.existsSync(destPath)) {
      const suffix = crypto.randomBytes(3).toString('hex');
      fileName = `${baseSlug}-${suffix}.${generated.ext}`;
      destPath = path.join(realArtifacts, fileName);
    }

    const relDest = path.relative(realArtifacts, destPath);
    if (relDest.startsWith('..') || path.isAbsolute(relDest)) {
      return { content: 'Refused to write outside the artifacts directory.', isError: true };
    }

    await fsp.writeFile(destPath, generated.bytes);
    const artifactRef = `artifact:${fileName}`;
    const inlineImage: PromptImage | undefined =
      generated.bytes.byteLength <= MAX_IMAGE_BYTES
        ? {
            mediaType: generated.mimeType,
            data: generated.bytes.toString('base64'),
          }
        : undefined;

    return {
      content: JSON.stringify({
        ok: true,
        artifactRef,
        relativePath: `artifacts/${fileName}`,
        mimeType: generated.mimeType,
        bytes: generated.bytes.byteLength,
        aspectRatio: prep.aspectRatio,
        modelLabel: generated.modelLabel,
        providerLabel: generated.providerLabel,
        embedMarkdown: `![${prep.prompt.slice(0, 80).replace(/[[\]\r\n]+/g, ' ').trim() || 'Generated image'}](${artifactRef})`,
      }),
      ...(inlineImage ? { image: inlineImage } : {}),
    };
  } catch (err) {
    return {
      content: `generate_image failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Approval-gated `edit_image` Pocket Agent tool (edits an existing workspace/artifact image -> workspace artifacts/)

export interface ImageEditApprovalPreview {
  kind: 'edit_image';
  imagePath: string;
  maskPath: string | null;
  referenceImageCount: number;
  prompt: string;
  filename: string | null;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export interface PreparedEditImage {
  ok: true;
  imagePath: string;
  maskPath: string | null;
  referenceImagePaths: string[];
  prompt: string;
  filenameSlug: string | null;
  preview: ImageEditApprovalPreview;
}

function resolveAllowedImageReadRoots(deps: InkToolVaultDeps): string[] {
  const roots: string[] = [];
  const attachedDocWs =
    deps.docWorkspaceId && deps.docWorkspaces ? deps.docWorkspaces.get(deps.docWorkspaceId) : null;
  for (const candidate of [attachedDocWs?.path, deps.docWorkspacePath, deps.workspacePath]) {
    if (candidate && !roots.includes(candidate)) {
      roots.push(candidate);
    }
  }
  return roots;
}

async function readWorkspaceRasterImage(
  roots: readonly string[],
  rawInputPath: string,
  fieldLabel: string,
): Promise<{ bytes: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; fileName: string }> {
  const trimmed = rawInputPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`${fieldLabel} must be a non-empty path without NUL bytes.`);
  }
  const primaryRoot = roots[0];
  if (!primaryRoot) {
    throw new Error('No workspace directory is available to read images from.');
  }

  let candidate: string;
  if (trimmed.startsWith('artifact:')) {
    const artifactName = trimmed.slice('artifact:'.length).trim();
    if (!artifactName || artifactName.includes('/') || artifactName.includes('\\') || artifactName.includes('..')) {
      throw new Error(`${fieldLabel} has an invalid artifact reference.`);
    }
    candidate = path.join(primaryRoot, 'artifacts', artifactName);
  } else if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    candidate = path.resolve(primaryRoot, trimmed);
  }

  let realTarget: string;
  try {
    realTarget = await fsp.realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`${fieldLabel} does not exist: ${trimmed}`);
    }
    throw new Error(`Cannot access ${fieldLabel}: ${(err as Error).message}`);
  }

  let contained = false;
  for (const root of roots) {
    try {
      const realRoot = await fsp.realpath(root);
      const rel = path.relative(realRoot, realTarget);
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        contained = true;
        break;
      }
    } catch {
      // Ignore unresolvable fallback roots.
    }
  }
  if (!contained) {
    throw new Error(`${fieldLabel} is outside the workspace directory.`);
  }

  const stat = await fsp.stat(realTarget);
  if (!stat.isFile()) {
    throw new Error(`${fieldLabel} must be a regular image file.`);
  }
  if (stat.size === 0 || stat.size > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(`${fieldLabel} size (${stat.size} bytes) is empty or exceeds the 10 MB limit.`);
  }

  const bytes = await fsp.readFile(realTarget);
  const extHint = path.extname(realTarget).toLowerCase();
  const fallbackMime =
    extHint === '.jpg' || extHint === '.jpeg'
      ? 'image/jpeg'
      : extHint === '.webp'
        ? 'image/webp'
        : 'image/png';
  const detected = detectRasterImageFormat(bytes, fallbackMime);
  return {
    bytes,
    mimeType: detected.mimeType,
    fileName: path.basename(realTarget),
  };
}

export function prepareEditImageApproval(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): PreparedEditImage | { ok: false; error: string } {
  if (!deps.clipartGenerate) {
    return { ok: false, error: 'Image editing service is not available on this server.' };
  }
  const imagePath = typeof args.imagePath === 'string' ? args.imagePath.trim() : '';
  if (!imagePath) {
    return { ok: false, error: 'Parameter `imagePath` must be a non-empty workspace or artifact: path.' };
  }
  if (imagePath.includes('\0')) {
    return { ok: false, error: 'Parameter `imagePath` contains an invalid NUL byte.' };
  }

  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return { ok: false, error: 'Parameter `prompt` must be a non-empty edit description.' };
  }
  if (prompt.length > 2000) {
    return { ok: false, error: 'Parameter `prompt` exceeds 2000 characters.' };
  }

  const maskPath =
    typeof args.maskPath === 'string' && args.maskPath.trim().length > 0
      ? args.maskPath.trim()
      : null;
  if (maskPath && maskPath.includes('\0')) {
    return { ok: false, error: 'Parameter `maskPath` contains an invalid NUL byte.' };
  }

  const referenceImagePaths: string[] = [];
  if (Array.isArray(args.referenceImagePaths)) {
    if (args.referenceImagePaths.length > 4) {
      return { ok: false, error: 'Parameter `referenceImagePaths` accepts at most 4 paths.' };
    }
    for (const rawRef of args.referenceImagePaths) {
      if (typeof rawRef !== 'string' || !rawRef.trim() || rawRef.includes('\0')) {
        return { ok: false, error: 'Each entry in `referenceImagePaths` must be a valid non-empty path.' };
      }
      referenceImagePaths.push(rawRef.trim());
    }
  }

  let filenameSlug: string | null = null;
  if (args.filename !== undefined && args.filename !== null && String(args.filename).trim() !== '') {
    const rawName = String(args.filename).trim();
    if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      return {
        ok: false,
        error: 'Parameter `filename` must be a plain file name without directory separators.',
      };
    }
    const slug = sanitizeImageFilenameSlug(rawName);
    if (!slug) {
      return { ok: false, error: 'Parameter `filename` contains no valid filename characters.' };
    }
    filenameSlug = slug;
  }

  const modelDesc = deps.clipartGenerate.describeImageModel();
  if (!modelDesc.configured || !modelDesc.modelLabel || !modelDesc.providerLabel) {
    return {
      ok: false,
      error:
        'No image model is configured. Pick an `image`-capable model (e.g. Ideogram `ideogram-4-6`, Gemini `gemini-nano-banana-3`, or OpenAI `gpt-image-1`) in Settings → Providers and Models.',
    };
  }

  const target = modelDesc.providerBaseUrl
    ? `${modelDesc.providerLabel} (${modelDesc.providerBaseUrl})`
    : modelDesc.providerLabel;
  const costDisclosure = `Editing "${imagePath}" sends the image and prompt to ${target} using ${modelDesc.modelLabel}, incurs per-image provider API charges, and saves the edited image to workspace artifacts/.`;

  return {
    ok: true,
    imagePath,
    maskPath,
    referenceImagePaths,
    prompt,
    filenameSlug,
    preview: {
      kind: 'edit_image',
      imagePath,
      maskPath,
      referenceImageCount: referenceImagePaths.length,
      prompt,
      filename: filenameSlug,
      modelLabel: modelDesc.modelLabel,
      providerLabel: modelDesc.providerLabel,
      providerBaseUrl: modelDesc.providerBaseUrl,
      costDisclosure,
    },
  };
}

export async function executeEditImageTool(
  deps: InkToolVaultDeps,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean; image?: PromptImage }> {
  const prep = prepareEditImageApproval(deps, args);
  if (!prep.ok) return { content: prep.error, isError: true };

  const roots = resolveAllowedImageReadRoots(deps);
  const workspaceRoot = roots[0];
  if (!workspaceRoot) {
    return { content: 'No workspace directory available to read or save edited images.', isError: true };
  }

  try {
    const sourceImg = await readWorkspaceRasterImage(roots, prep.imagePath, 'imagePath');
    const maskImg = prep.maskPath
      ? await readWorkspaceRasterImage(roots, prep.maskPath, 'maskPath')
      : null;
    const referenceImages = [];
    for (const refPath of prep.referenceImagePaths) {
      referenceImages.push(await readWorkspaceRasterImage(roots, refPath, 'referenceImagePaths'));
    }

    const edited = await deps.clipartGenerate!.editRawImage({
      prompt: prep.prompt,
      imageBytes: sourceImg.bytes,
      imageMimeType: sourceImg.mimeType,
      imageFileName: sourceImg.fileName,
      ...(maskImg
        ? {
            maskBytes: maskImg.bytes,
            maskMimeType: maskImg.mimeType,
            maskFileName: maskImg.fileName,
          }
        : {}),
      ...(referenceImages.length > 0 ? { referenceImages } : {}),
    });

    const artifactsDir = path.join(workspaceRoot, 'artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    const realRoot = await fsp.realpath(workspaceRoot);
    const realArtifacts = await fsp.realpath(artifactsDir);
    const relArtifacts = path.relative(realRoot, realArtifacts);
    if (relArtifacts.startsWith('..') || path.isAbsolute(relArtifacts)) {
      return { content: 'Refused to write outside the workspace artifacts directory.', isError: true };
    }

    const fallbackBase =
      sanitizeImageFilenameSlug(sourceImg.fileName) || 'edited-image';
    const baseSlug = prep.filenameSlug ?? `${fallbackBase}-edit`;
    let fileName = `${baseSlug}.${edited.ext}`;
    let destPath = path.join(realArtifacts, fileName);
    if (fs.existsSync(destPath)) {
      const suffix = crypto.randomBytes(3).toString('hex');
      fileName = `${baseSlug}-${suffix}.${edited.ext}`;
      destPath = path.join(realArtifacts, fileName);
    }

    const relDest = path.relative(realArtifacts, destPath);
    if (relDest.startsWith('..') || path.isAbsolute(relDest)) {
      return { content: 'Refused to write outside the artifacts directory.', isError: true };
    }

    await fsp.writeFile(destPath, edited.bytes);
    const artifactRef = `artifact:${fileName}`;
    const inlineImage: PromptImage | undefined =
      edited.bytes.byteLength <= MAX_IMAGE_BYTES
        ? {
            mediaType: edited.mimeType,
            data: edited.bytes.toString('base64'),
          }
        : undefined;

    return {
      content: JSON.stringify({
        ok: true,
        artifactRef,
        relativePath: `artifacts/${fileName}`,
        sourceImagePath: prep.imagePath,
        mimeType: edited.mimeType,
        bytes: edited.bytes.byteLength,
        modelLabel: edited.modelLabel,
        providerLabel: edited.providerLabel,
        embedMarkdown: `![${prep.prompt.slice(0, 80).replace(/[[\]\r\n]+/g, ' ').trim() || 'Edited image'}](${artifactRef})`,
      }),
      ...(inlineImage ? { image: inlineImage } : {}),
    };
  } catch (err) {
    return {
      content: `edit_image failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}
