import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import {
  STICKER_CATEGORIES,
  STICKER_OCCASIONS,
  STICKER_STYLE_PRESETS,
  type ClipartImportResponse,
  type ClipartListResponse,
  type ClipartSticker,
  type RemoteStickerSearchItem,
  type RemoteStickerSearchResponse,
  type RemoteStickerSource,
  type StageStickerInVaultResponse,
  type StickerGenerateStatusResponse,
  type StickerGenerationMode,
  type StickerOccasion,
  type StickerStylePreset,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

export interface StickerTrayProps {
  api?: ApiClient;
  vaultId?: string;
  mode: 'notebook' | 'text-note' | 'manager';
  /** Compact Goodnotes-style floating popover (default for notebook/text-note) vs full Settings manager. */
  variant?: 'popover' | 'manager';
  open: boolean;
  onClose?: () => void;
  /** Optional toolbar button ref used to anchor the Goodnotes floating popover beneath it. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Called immediately on one-tap when placing onto an ink notebook page (no dialog). */
  onSelectForNotebook?: (sticker: ClipartSticker) => void;
  /** Called immediately on one-tap in a Markdown note after staging in `Assets/clipart/`. */
  onInsertInTextNote?: (embedText: string, res: StageStickerInVaultResponse) => void;
}

const OCCASION_LABELS: Partial<Record<StickerOccasion, string>> = {
  'new-year': 'New Year',
  'mlk-day': 'MLK Day',
  'lunar-new-year-eve': 'CNY Eve',
  'lunar-new-year': 'Lunar New Year',
  valentines: "Valentine's",
  'presidents-day': "Presidents' Day",
  'lantern-festival': 'Lantern Festival',
  easter: 'Easter',
  qingming: 'Qingming',
  'mothers-day': "Mother's Day",
  'memorial-day': 'Memorial Day',
  'dragon-boat': 'Dragon Boat',
  juneteenth: 'Juneteenth',
  'fathers-day': "Father's Day",
  'independence-day-us': 'July 4',
  qixi: 'Qixi',
  'labor-day': 'Labor Day',
  'mid-autumn': 'Mid-Autumn',
  'double-ninth': 'Double Ninth',
  'columbus-day': 'Columbus Day',
  halloween: 'Halloween',
  'veterans-day': 'Veterans Day',
  'thanksgiving-us': 'Thanksgiving',
  dongzhi: 'Dongzhi',
  christmas: 'Christmas',
  laba: 'Laba',
  birthday: 'Birthday',
  travel: 'Travel',
  moving: 'Moving',
  medical: 'Medical',
};

const STYLE_PRESET_LABELS: Readonly<Record<StickerStylePreset, string>> = {
  'flat-sticker': 'Flat sticker',
  'line-icon': 'Line icon',
  watercolor: 'Watercolor',
  emoji: 'Emoji-like',
};

export function formatOccasionLabel(slug: string): string {
  return (
    OCCASION_LABELS[slug as StickerOccasion] ??
    slug
      .split('-')
      .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1) : ''))
      .join(' ')
  );
}

/**
 * PA-297 (Ink Notebooks 2): One-tap shared sticker/clipart tray with recents,
 * favorites, search, occasion & category filters, upload/zip/PDF extraction,
 * metadata editor, and optional AI auto-tagging.
 */
export function StickerTray({
  api: apiProp,
  vaultId = '',
  mode,
  variant,
  open,
  onClose,
  anchorRef,
  onSelectForNotebook,
  onInsertInTextNote,
}: StickerTrayProps): JSX.Element | null {
  const hostApi = useHostApi();
  const endpoint = useHostEndpoint();
  const api = apiProp ?? hostApi;
  const resolvedVariant: 'popover' | 'manager' =
    variant ?? (mode === 'manager' ? 'manager' : 'popover');
  const [data, setData] = useState<ClipartListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [occasionFilter, setOccasionFilter] = useState<StickerOccasion | ''>('');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [tab, setTab] = useState<'all' | 'favorites' | 'recent' | 'download' | 'generate'>('all');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; caretLeft: number } | null>(null);

  // PA-299: Remote sticker download (Iconify / Openclipart) state
  const [remoteSource, setRemoteSource] = useState<RemoteStickerSource>('iconify');
  const [remoteQuery, setRemoteQuery] = useState('');
  const [remoteResults, setRemoteResults] = useState<RemoteStickerSearchResponse | null>(null);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [downloadingRemoteId, setDownloadingRemoteId] = useState<string | null>(null);
  const [downloadedByRemoteId, setDownloadedByRemoteId] = useState<Record<string, ClipartSticker>>({});

  // PA-299: AI sticker generation state
  const [genStatus, setGenStatus] = useState<StickerGenerateStatusResponse | null>(null);
  const [genPrompt, setGenPrompt] = useState('');
  const [genStyle, setGenStyle] = useState<StickerStylePreset>('flat-sticker');
  const [genMode, setGenMode] = useState<StickerGenerationMode>('auto');
  const [genOccasions, setGenOccasions] = useState<Set<StickerOccasion>>(new Set());
  const [genRemoveBg, setGenRemoveBg] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [lastGenerated, setLastGenerated] = useState<ClipartSticker | null>(null);

  const effectiveGenMode: 'image' | 'svg' | null = useMemo(() => {
    if (!genStatus) return null;
    if (genMode === 'image') return genStatus.imageConfigured ? 'image' : null;
    if (genMode === 'svg') return genStatus.svgConfigured ? 'svg' : null;
    if (genStatus.mode === 'image' || genStatus.mode === 'svg') return genStatus.mode;
    if (genStatus.imageConfigured) return 'image';
    if (genStatus.svgConfigured) return 'svg';
    return genStatus.configured ? 'image' : null;
  }, [genStatus, genMode]);

  const activeGenModelInfo = useMemo(() => {
    if (!genStatus) return null;
    if (effectiveGenMode === 'svg') {
      return {
        label: genStatus.svgModelLabel ?? genStatus.modelLabel,
        provider: genStatus.svgProviderLabel ?? genStatus.providerLabel,
        modeLabel: 'Vector SVG',
      };
    }
    if (effectiveGenMode === 'image') {
      return {
        label: genStatus.imageModelLabel ?? genStatus.modelLabel,
        provider: genStatus.imageProviderLabel ?? genStatus.providerLabel,
        modeLabel: 'Image PNG',
      };
    }
    return null;
  }, [genStatus, effectiveGenMode]);

  const canGenerateInSelectedMode = genStatus === null || effectiveGenMode !== null;

  // Upload / import state
  const [importing, setImporting] = useState(false);
  const [autoTagOnImport, setAutoTagOnImport] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);

  // Metadata editor + notice modal state
  const [editingSticker, setEditingSticker] = useState<ClipartSticker | null>(null);
  const [editName, setEditName] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editCategory, setEditCategory] = useState('icon');
  const [editOccasions, setEditOccasions] = useState<Set<StickerOccasion>>(new Set());
  const [editLicense, setEditLicense] = useState('');
  const [editAttribution, setEditAttribution] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const loadStickers = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.listClipart(
          {
            ...(query.trim() ? { q: query.trim() } : {}),
            ...(occasionFilter ? { occasion: occasionFilter } : {}),
            ...(resolvedVariant === 'manager' && categoryFilter ? { category: categoryFilter } : {}),
          },
          signal,
        );
        if (!signal?.aborted) {
          setData(res);
        }
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : 'Failed to load stickers.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [api, query, occasionFilter, categoryFilter, resolvedVariant],
  );

  useEffect(() => {
    if (!open || resolvedVariant !== 'popover' || typeof window === 'undefined') {
      setPopoverPos(null);
      return;
    }
    const update = () => {
      const anchor = anchorRef?.current;
      const popW = Math.min(324, window.innerWidth - 16);
      if (!anchor) {
        setPopoverPos({ top: 56, left: Math.max(8, window.innerWidth - popW - 12), caretLeft: popW - 44 });
        return;
      }
      const r = anchor.getBoundingClientRect();
      const centerX = r.left + r.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(centerX - popW / 2)));
      const top = Math.min(window.innerHeight - 200, Math.round(r.bottom + 8));
      const caretLeft = Math.max(20, Math.min(popW - 20, Math.round(centerX - left)));
      setPopoverPos({ top, left, caretLeft });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, resolvedVariant, anchorRef]);

  useEffect(() => {
    if (!open || resolvedVariant !== 'popover' || !onClose || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, resolvedVariant, anchorRef, onClose]);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      void loadStickers(ac.signal);
    }, query ? 120 : 0);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [open, query, loadStickers]);

  useEffect(() => {
    if (!open || tab !== 'generate') return;
    const ac = new AbortController();
    void api
      .getStickerGenerateStatus(ac.signal)
      .then((st) => {
        if (!ac.signal.aborted) setGenStatus(st);
      })
      .catch(() => {
        // Ignore transient status fetch failure
      });
    return () => ac.abort();
  }, [open, tab, api]);

  const favoriteSet = useMemo(() => new Set(data?.favoriteIds ?? []), [data?.favoriteIds]);
  const byId = useMemo(() => {
    const map = new Map<string, ClipartSticker>();
    for (const s of data?.stickers ?? []) map.set(s.id, s);
    return map;
  }, [data?.stickers]);

  const recentStickers = useMemo(() => {
    const ids = data?.recentIds ?? [];
    return ids.map((id) => byId.get(id)).filter((s): s is ClipartSticker => Boolean(s));
  }, [data?.recentIds, byId]);

  const categoryPacks = useMemo(() => {
    const all = data?.stickers ?? [];
    const seen = new Map<string, ClipartSticker>();
    for (const s of all) {
      if (s.category && !seen.has(s.category)) {
        seen.set(s.category, s);
      }
    }
    return [...seen.entries()].map(([category, preview]) => ({
      category,
      label: category[0] ? category[0].toUpperCase() + category.slice(1) : category,
      preview,
    }));
  }, [data?.stickers]);

  const visibleStickers = useMemo(() => {
    const all = data?.stickers ?? [];
    if (tab === 'favorites') return all.filter((s) => favoriteSet.has(s.id));
    if (tab === 'recent') return recentStickers;
    if (resolvedVariant === 'popover' && categoryFilter) {
      return all.filter((s) => s.category === categoryFilter);
    }
    return all;
  }, [data?.stickers, tab, favoriteSet, recentStickers, resolvedVariant, categoryFilter]);

  if (!open) return null;

  const settingsHref = endpoint.basePath ? `#${endpoint.basePath}/settings` : '#/settings';

  const handleOneTapSticker = async (sticker: ClipartSticker): Promise<void> => {
    if (mode === 'manager') {
      openEditor(sticker);
      return;
    }
    setError(null);
    // Record recents in background
    void api.updateClipartPrefs({ recentId: sticker.id }).then((prefs) => {
      setData((prev) =>
        prev ? { ...prev, recentIds: prefs.recentIds, favoriteIds: prefs.favoriteIds } : prev,
      );
    }).catch(() => {});

    if (mode === 'notebook') {
      onSelectForNotebook?.(sticker);
      if (resolvedVariant === 'popover') onClose?.();
      return;
    }

    // Text-note mode: copy to `<vault>/Assets/clipart/` (deduped by sha256) and insert `![[file.svg|48]]`
    try {
      const staged = await api.stageClipartInVault(vaultId, sticker.id, 48);
      onInsertInTextNote?.(staged.embedText, staged);
      setStatusMsg(`Inserted ${staged.embedText}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to insert sticker into note.');
    }
  };

  const handleToggleFavorite = async (sticker: ClipartSticker): Promise<void> => {
    const nextFav = !favoriteSet.has(sticker.id);
    try {
      const prefs = await api.updateClipartPrefs({
        favoriteId: sticker.id,
        favorite: nextFav,
      });
      setData((prev) =>
        prev ? { ...prev, recentIds: prefs.recentIds, favoriteIds: prefs.favoriteIds } : prev,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update favorite.');
    }
  };

  const handleImportOutcome = async (label: string, res: ClipartImportResponse): Promise<void> => {
    const parts = [`${label}: ${res.imported.length} imported`];
    if (res.skippedDuplicates > 0) parts.push(`${res.skippedDuplicates} duplicates skipped`);
    if (res.extractedFromPdf) {
      parts.push(
        `(${res.extractedFromPdf.totalImages} PDF images, ${res.extractedFromPdf.withAlphaCount} transparent)`,
      );
    }
    if (res.autoTagModel) parts.push(`auto-tagged via ${res.autoTagModel}`);
    if (res.errors.length > 0) parts.push(`${res.errors.length} error(s): ${res.errors[0]}`);
    setStatusMsg(parts.join(' · '));
    await loadStickers();
  };

  const handleUploadFiles = async (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) return;
    setImporting(true);
    setError(null);
    setStatusMsg(null);
    try {
      let totalImported = 0;
      let totalSkipped = 0;
      const errors: string[] = [];
      for (const file of Array.from(files)) {
        const res = await api.importClipartRaw(file, {
          fileName: file.name,
          pack: 'uploads',
          autoTag: autoTagOnImport,
        });
        totalImported += res.imported.length;
        totalSkipped += res.skippedDuplicates;
        errors.push(...res.errors);
      }
      await handleImportOutcome('Upload', {
        imported: Array.from({ length: totalImported }) as unknown as ClipartSticker[],
        skippedDuplicates: totalSkipped,
        errors,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleImportZip = async (files: FileList | null): Promise<void> => {
    const file = files?.[0];
    if (!file) return;
    setImporting(true);
    setError(null);
    setStatusMsg(null);
    try {
      const packName = file.name.replace(/\.zip$/i, '') || 'zip-import';
      const res = await api.importClipartZip(file, { pack: packName, autoTag: autoTagOnImport });
      await handleImportOutcome('Zip import', res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Zip import failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleExtractPdf = async (files: FileList | null): Promise<void> => {
    const file = files?.[0];
    if (!file) return;
    setImporting(true);
    setError(null);
    setStatusMsg(null);
    try {
      const packName = file.name.replace(/\.pdf$/i, '') || 'pdf-stickers';
      const res = await api.importClipartPdf(file, {
        pack: packName,
        autoTag: autoTagOnImport,
      });
      await handleImportOutcome('PDF extract', res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PDF sticker extraction failed.');
    } finally {
      setImporting(false);
    }
  };

  const openEditor = (s: ClipartSticker): void => {
    setEditingSticker(s);
    setEditName(s.name);
    setEditTags(s.tags.join(', '));
    setEditCategory(s.category);
    setEditOccasions(new Set(s.occasions));
    setEditLicense(s.license);
    setEditAttribution(s.attribution);
  };

  const handleSaveMetadata = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!editingSticker || !editName.trim()) return;
    setSavingMeta(true);
    setError(null);
    try {
      const updated = await api.updateClipartSticker(editingSticker.id, {
        name: editName.trim(),
        tags: editTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        category: editCategory,
        occasions: [...editOccasions],
        license: editLicense.trim() || 'Unknown',
        attribution: editAttribution.trim(),
      });
      setEditingSticker(null);
      setStatusMsg(`Saved metadata for ${updated.sticker.name}`);
      await loadStickers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save metadata.');
    } finally {
      setSavingMeta(false);
    }
  };

  const handleAutoTag = async (sticker: ClipartSticker): Promise<void> => {
    setSavingMeta(true);
    setError(null);
    try {
      const res = await api.autoTagClipartSticker(sticker.id);
      if (editingSticker?.id === sticker.id) {
        openEditor(res.sticker);
      }
      setStatusMsg(`Auto-tagged "${res.sticker.name}" via ${res.modelUsed}`);
      await loadStickers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Auto-tag failed.');
    } finally {
      setSavingMeta(false);
    }
  };

  const handleRemoteSearch = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    const q = remoteQuery.trim();
    if (!q) return;
    setRemoteSearching(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await api.searchRemoteClipart({ source: remoteSource, q, limit: 32 });
      setRemoteResults(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remote sticker search failed.');
    } finally {
      setRemoteSearching(false);
    }
  };

  const handleRemoteDownload = async (item: RemoteStickerSearchItem): Promise<void> => {
    setDownloadingRemoteId(item.remoteId);
    setError(null);
    setStatusMsg(null);
    try {
      const req =
        item.source === 'iconify'
          ? {
              source: 'iconify' as const,
              prefix: item.prefix ?? item.remoteId.split(':')[0] ?? '',
              name: item.name,
              autoTag: autoTagOnImport,
            }
          : {
              source: 'openclipart' as const,
              id: item.remoteId,
              title: item.title,
              tags: item.tags,
              autoTag: autoTagOnImport,
            };
      const res = await api.downloadRemoteClipart(req);
      setDownloadedByRemoteId((prev) => ({ ...prev, [item.remoteId]: res.sticker }));
      setStatusMsg(
        res.duplicate
          ? `Already in library: ${res.sticker.name} (${res.sticker.license})`
          : `Added "${res.sticker.name}" (${res.sticker.license}) to library`,
      );
      await loadStickers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download sticker.');
    } finally {
      setDownloadingRemoteId(null);
    }
  };

  const handleGenerateSticker = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const prompt = genPrompt.trim();
    if (!prompt) return;
    setGenerating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await api.generateClipartSticker({
        prompt,
        style: genStyle,
        ...(genMode !== 'auto' ? { mode: genMode } : {}),
        ...(genOccasions.size > 0 ? { occasions: [...genOccasions] } : {}),
        removeBackground: effectiveGenMode === 'svg' ? false : genRemoveBg,
        autoTag: autoTagOnImport,
      });
      setLastGenerated(res.sticker);
      const formatNote =
        res.generationMode === 'svg' || res.sticker.format === 'svg'
          ? ' (vector SVG)'
          : res.backgroundRemoved
            ? ' (transparent PNG)'
            : '';
      setStatusMsg(
        `Generated "${res.sticker.name}" via ${res.modelLabel}${formatNote} — added to library`,
      );
      await loadStickers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sticker generation failed.');
    } finally {
      setGenerating(false);
    }
  };

  if (resolvedVariant === 'popover') {
    const activeTitle =
      tab === 'recent'
        ? 'Recent'
        : tab === 'favorites'
          ? 'Favorites'
          : tab === 'download'
            ? 'Download'
            : tab === 'generate'
              ? 'Generate'
              : categoryFilter
                ? categoryFilter[0]!.toUpperCase() + categoryFilter.slice(1)
                : 'Stickers';

    return (
      <div
        ref={popoverRef}
        className="sticker-popover"
        data-testid="sticker-tray"
        role="dialog"
        aria-label="Sticker library popover"
        style={
          popoverPos
            ? {
                top: `${popoverPos.top}px`,
                left: `${popoverPos.left}px`,
                ['--popover-caret-left' as string]: `${popoverPos.caretLeft}px`,
              }
            : undefined
        }
      >
        <div className="ink-nb-popover-caret" aria-hidden="true" />
        <div className="sticker-popover-head">
          <button
            type="button"
            className="sticker-popover-circle-btn"
            aria-label="Close sticker tray"
            data-testid="sticker-tray-close"
            onClick={() => onClose?.()}
          >
            <Icon name="close" size={14} />
          </button>
          <div className="sticker-popover-title-wrap">
            <strong>{activeTitle}</strong>
            {(tab === 'all' || tab === 'favorites' || tab === 'recent') && (
              <button
                type="button"
                className={`sticker-popover-search-toggle${searchOpen || query ? ' active' : ''}`}
                title="Search stickers"
                aria-label="Search stickers"
                onClick={() => setSearchOpen((v) => !v)}
              >
                <Icon name="search" size={13} />
              </button>
            )}
          </div>
          <a
            href={settingsHref}
            className="sticker-popover-circle-btn"
            title="Manage stickers in Settings (upload, import ZIP/PDF, edit)"
            aria-label="Manage stickers in Settings"
            data-testid="sticker-tray-manage-btn"
            onClick={() => onClose?.()}
          >
            <Icon name="settings" size={14} />
          </a>
        </div>

        {(searchOpen || query) && (tab === 'all' || tab === 'favorites' || tab === 'recent') && (
          <div className="sticker-popover-search-row">
            <input
              type="search"
              className="sticker-tray-search"
              placeholder="Search stickers…"
              aria-label="Search stickers"
              data-testid="sticker-tray-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          </div>
        )}

        {statusMsg && (
          <div className="sticker-tray-status" role="status">
            {statusMsg}
          </div>
        )}
        {error && (
          <div className="sticker-tray-error" role="alert">
            {error}
          </div>
        )}

        {tab === 'download' ? (
          <div className="sticker-tray-remote-panel" data-testid="sticker-remote-panel">
            <form className="sticker-tray-remote-form" onSubmit={(e) => void handleRemoteSearch(e)}>
              <select
                className="sticker-tray-select"
                aria-label="Remote sticker source"
                data-testid="sticker-remote-source"
                value={remoteSource}
                onChange={(e) => setRemoteSource(e.target.value as RemoteStickerSource)}
              >
                <option value="iconify">Iconify</option>
                <option value="openclipart">Openclipart</option>
              </select>
              <input
                type="search"
                className="sticker-tray-search"
                placeholder="Search icons…"
                aria-label="Search remote stickers"
                data-testid="sticker-remote-query"
                value={remoteQuery}
                onChange={(e) => setRemoteQuery(e.target.value)}
              />
              <button
                type="submit"
                className="notes-btn small primary"
                disabled={remoteSearching || !remoteQuery.trim()}
                data-testid="sticker-remote-search-btn"
              >
                {remoteSearching ? '…' : 'Go'}
              </button>
            </form>
            {remoteResults && (
              <div className="sticker-popover-grid">
                {remoteResults.items.map((item) => {
                  const previewUrl =
                    item.source === 'iconify'
                      ? api.clipartRemotePreviewUrl({
                          source: 'iconify',
                          prefix: item.prefix ?? item.remoteId.split(':')[0] ?? '',
                          name: item.name,
                        })
                      : api.clipartRemotePreviewUrl({ source: 'openclipart', id: item.remoteId });
                  const imported = downloadedByRemoteId[item.remoteId];
                  const isBusy = downloadingRemoteId === item.remoteId;
                  return (
                    <button
                      key={item.remoteId}
                      type="button"
                      className="sticker-popover-tile"
                      disabled={isBusy}
                      title={item.title}
                      onClick={() => {
                        if (imported) void handleOneTapSticker(imported);
                        else void handleRemoteDownload(item);
                      }}
                    >
                      <img src={previewUrl} alt={item.title} loading="lazy" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : tab === 'generate' ? (
          <div className="sticker-tray-generate-panel" data-testid="sticker-generate-panel">
            {genStatus && (
              <div className="sticker-tray-generate-disclosure" data-testid="sticker-generate-disclosure">
                {activeGenModelInfo ? (
                  <span>
                    <strong>{activeGenModelInfo.modeLabel}</strong> · {activeGenModelInfo.label}
                  </span>
                ) : (
                  <span>{genStatus.costDisclosure}</span>
                )}
              </div>
            )}
            <form className="sticker-tray-generate-form" onSubmit={(e) => void handleGenerateSticker(e)}>
              <textarea
                rows={2}
                placeholder="Describe sticker (e.g. red lantern)…"
                data-testid="sticker-generate-prompt"
                value={genPrompt}
                onChange={(e) => setGenPrompt(e.target.value)}
                required
              />
              <div className="sticker-tray-generate-actions">
                {genStatus && (genStatus.imageConfigured || genStatus.svgConfigured) && (
                  <select
                    className="sticker-tray-select"
                    aria-label="Sticker output format"
                    data-testid="sticker-generate-mode"
                    value={effectiveGenMode ?? 'svg'}
                    onChange={(e) => setGenMode(e.target.value as StickerGenerationMode)}
                  >
                    {genStatus.svgConfigured && <option value="svg">Vector (SVG)</option>}
                    {genStatus.imageConfigured && <option value="image">Image (PNG)</option>}
                  </select>
                )}
                <button
                  type="submit"
                  className="notes-btn small primary"
                  disabled={generating || !genPrompt.trim() || !canGenerateInSelectedMode}
                  data-testid="sticker-generate-submit"
                >
                  <Icon name="sparkles" size={12} />
                  <span>{generating ? 'Generating…' : 'Generate'}</span>
                </button>
              </div>
            </form>
            {lastGenerated && (
              <div className="sticker-tray-generated-result" data-testid="sticker-generate-result">
                <img src={api.clipartFileUrl(lastGenerated.id)} alt={lastGenerated.name} />
                <button
                  type="button"
                  className="notes-btn small primary"
                  data-testid="sticker-generate-place-btn"
                  onClick={() => void handleOneTapSticker(lastGenerated)}
                >
                  Place
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="sticker-popover-body">
            {loading && !data ? (
              <div className="sticker-tray-empty">Loading stickers…</div>
            ) : visibleStickers.length === 0 ? (
              <div className="sticker-tray-empty">
                {tab === 'recent'
                  ? 'No recent stickers yet.'
                  : tab === 'favorites'
                    ? 'Star any sticker to save it here.'
                    : 'No matching stickers.'}
              </div>
            ) : (
              <div className="sticker-popover-grid" role="list">
                {visibleStickers.map((s) => {
                  const isFav = favoriteSet.has(s.id);
                  return (
                    <div key={s.id} role="listitem" className="sticker-popover-tile-wrap" data-sticker-id={s.id}>
                      <button
                        type="button"
                        className="sticker-popover-tile"
                        title={`${s.name} — Tap to ${mode === 'notebook' ? 'place' : 'insert'}`}
                        data-testid={`sticker-tap-${s.id}`}
                        onClick={() => void handleOneTapSticker(s)}
                      >
                        <img src={api.clipartFileUrl(s.id)} alt={s.name} loading="lazy" />
                      </button>
                      <button
                        type="button"
                        className={`sticker-popover-fav-dot${isFav ? ' active' : ''}`}
                        aria-label={isFav ? `Unfavorite ${s.name}` : `Favorite ${s.name}`}
                        title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleFavorite(s);
                        }}
                      >
                        <Icon name="star" size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Goodnotes-style bottom horizontal circular pack dock */}
        <div className="sticker-popover-dock" role="tablist" aria-label="Sticker collections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'recent'}
            className={`sticker-dock-item sticker-dock-item--recent${tab === 'recent' ? ' active' : ''}`}
            title={`Recent (${recentStickers.length})`}
            aria-label="Recent stickers"
            onClick={() => {
              setTab('recent');
              setCategoryFilter('');
            }}
          >
            <Icon name="clock" size={16} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'favorites'}
            className={`sticker-dock-item${tab === 'favorites' ? ' active' : ''}`}
            title={`Favorites (${data?.favoriteIds.length ?? 0})`}
            aria-label="Favorite stickers"
            onClick={() => {
              setTab('favorites');
              setCategoryFilter('');
            }}
          >
            <Icon name="star" size={15} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'all' && !categoryFilter}
            className={`sticker-dock-item${tab === 'all' && !categoryFilter ? ' active' : ''}`}
            title={`All stickers (${data?.total ?? 0})`}
            aria-label="All stickers"
            onClick={() => {
              setTab('all');
              setCategoryFilter('');
            }}
          >
            <Icon name="dashboard" size={15} />
          </button>
          {categoryPacks.map((pack) => (
            <button
              key={pack.category}
              type="button"
              role="tab"
              aria-selected={tab === 'all' && categoryFilter === pack.category}
              className={`sticker-dock-item sticker-dock-item--pack${tab === 'all' && categoryFilter === pack.category ? ' active' : ''}`}
              title={pack.label}
              aria-label={pack.label}
              onClick={() => {
                setTab('all');
                setCategoryFilter(pack.category);
              }}
            >
              <img src={api.clipartFileUrl(pack.preview.id)} alt={pack.label} loading="lazy" />
            </button>
          ))}
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'download'}
            data-testid="sticker-tray-tab-download"
            className={`sticker-dock-item${tab === 'download' ? ' active' : ''}`}
            title="Download stickers (Iconify / Openclipart)"
            aria-label="Download"
            onClick={() => setTab('download')}
          >
            <Icon name="download" size={14} />
            <span className="sr-only">Download</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'generate'}
            data-testid="sticker-tray-tab-generate"
            className={`sticker-dock-item${tab === 'generate' ? ' active' : ''}`}
            title="Generate AI sticker"
            aria-label="Generate"
            onClick={() => setTab('generate')}
          >
            <Icon name="sparkles" size={14} />
            <span className="sr-only">Generate</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="sticker-tray sticker-tray--manager" data-testid="sticker-tray" role="region" aria-label="Sticker library manager">
      <div className="sticker-tray-head">
        <div className="sticker-tray-title">
          <Icon name="sparkles" size={14} />
          <strong>Sticker Library</strong>
          <span className="sticker-tray-hint">
            {mode === 'manager'
              ? 'Upload, import ZIP/PDF packs, download, generate, and organize stickers'
              : mode === 'notebook'
                ? 'Tap once to place on page'
                : 'Tap once to insert inline'}
          </span>
        </div>
        <div className="sticker-tray-head-actions">
          <button
            type="button"
            className="notes-btn small"
            title="View third-party clipart attributions"
            onClick={() => {
              if (noticeText !== null) {
                setNoticeText(null);
              } else {
                void api.getClipartNotice().then((r) => setNoticeText(r.content)).catch(() => {});
              }
            }}
          >
            Credits
          </button>
          {onClose && (
            <button
              type="button"
              className="notes-btn small icon-only"
              aria-label="Close sticker tray"
              data-testid="sticker-tray-close"
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Filters + Tabs */}
      <div className="sticker-tray-controls">
        <div className="sticker-tray-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'all'}
            className={`notes-btn small${tab === 'all' ? ' active' : ''}`}
            onClick={() => setTab('all')}
          >
            All ({data?.total ?? 0})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'favorites'}
            className={`notes-btn small${tab === 'favorites' ? ' active' : ''}`}
            onClick={() => setTab('favorites')}
          >
            Favorites ({data?.favoriteIds.length ?? 0})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'recent'}
            className={`notes-btn small${tab === 'recent' ? ' active' : ''}`}
            onClick={() => setTab('recent')}
          >
            Recent ({recentStickers.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'download'}
            data-testid="sticker-tray-tab-download"
            className={`notes-btn small${tab === 'download' ? ' active' : ''}`}
            onClick={() => setTab('download')}
          >
            <Icon name="download" size={12} />
            <span>Download</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'generate'}
            data-testid="sticker-tray-tab-generate"
            className={`notes-btn small${tab === 'generate' ? ' active' : ''}`}
            onClick={() => setTab('generate')}
          >
            <Icon name="sparkles" size={12} />
            <span>Generate</span>
          </button>
        </div>

        {(tab === 'all' || tab === 'favorites' || tab === 'recent') && (
          <>
            <input
              type="search"
              className="sticker-tray-search"
              placeholder="Search stickers…"
              aria-label="Search stickers"
              data-testid="sticker-tray-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />

            <select
              className="sticker-tray-select"
              aria-label="Filter by occasion"
              data-testid="sticker-tray-occasion"
              value={occasionFilter}
              onChange={(e) => setOccasionFilter(e.target.value as StickerOccasion | '')}
            >
              <option value="">All occasions</option>
              {STICKER_OCCASIONS.map((occ) => (
                <option key={occ} value={occ}>
                  {formatOccasionLabel(occ)}
                </option>
              ))}
            </select>

            <select
              className="sticker-tray-select"
              aria-label="Filter by category"
              data-testid="sticker-tray-category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              <option value="">All categories</option>
              {(data?.categories?.length ? data.categories : [...STICKER_CATEGORIES]).map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </>
        )}
      </div>

      {/* Upload / Zip / Extract PDF bar */}
      <div className="sticker-tray-import-bar">
        <button
          type="button"
          className="notes-btn small"
          disabled={importing}
          data-testid="sticker-tray-upload-btn"
          onClick={() => fileInputRef.current?.click()}
        >
          <Icon name="upload" size={13} />
          <span>Upload SVG/PNG</span>
        </button>
        <button
          type="button"
          className="notes-btn small"
          disabled={importing}
          data-testid="sticker-tray-zip-btn"
          onClick={() => zipInputRef.current?.click()}
        >
          <span>Import Zip</span>
        </button>
        <button
          type="button"
          className="notes-btn small"
          disabled={importing}
          data-testid="sticker-tray-pdf-btn"
          onClick={() => pdfInputRef.current?.click()}
        >
          <span>Extract PDF</span>
        </button>
        <label className="sticker-tray-autotag-toggle" title="Auto-tag imported stickers with configured vision/chat model">
          <input
            type="checkbox"
            checked={autoTagOnImport}
            onChange={(e) => setAutoTagOnImport(e.target.checked)}
          />
          <span>AI auto-tag</span>
        </label>

        <input
          ref={fileInputRef}
          type="file"
          hidden
          multiple
          accept=".svg,.png,.webp,image/svg+xml,image/png,image/webp"
          onChange={(e) => {
            void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={zipInputRef}
          type="file"
          hidden
          accept=".zip,application/zip"
          onChange={(e) => {
            void handleImportZip(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={pdfInputRef}
          type="file"
          hidden
          accept=".pdf,application/pdf"
          onChange={(e) => {
            void handleExtractPdf(e.target.files);
            e.target.value = '';
          }}
        />
      </div>

      {statusMsg && (
        <div className="sticker-tray-status" role="status">
          <span>{statusMsg}</span>
        </div>
      )}
      {error && (
        <div className="sticker-tray-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {noticeText !== null && (
        <pre className="sticker-tray-notice-box" aria-label="Sticker licenses and credits">
          {noticeText}
        </pre>
      )}

      {/* Metadata Editor Drawer */}
      {editingSticker && (
        <form className="sticker-tray-editor" onSubmit={(e) => void handleSaveMetadata(e)}>
          <div className="sticker-tray-editor-head">
            <strong>Edit sticker: {editingSticker.name}</strong>
            <div className="sticker-tray-editor-head-actions">
              <button
                type="button"
                className="notes-btn small"
                disabled={savingMeta}
                onClick={() => void handleAutoTag(editingSticker)}
              >
                AI Auto-tag
              </button>
              <button
                type="button"
                className="notes-btn small danger"
                disabled={savingMeta}
                onClick={() => {
                  void api.deleteClipartSticker(editingSticker.id).then(() => {
                    setEditingSticker(null);
                    void loadStickers();
                  });
                }}
              >
                Delete
              </button>
            </div>
          </div>
          <div className="sticker-tray-editor-fields">
            <label>
              <span>Name</span>
              <input value={editName} onChange={(e) => setEditName(e.target.value)} required />
            </label>
            <label>
              <span>Category</span>
              <input value={editCategory} onChange={(e) => setEditCategory(e.target.value)} />
            </label>
            <label>
              <span>Tags (comma-separated)</span>
              <input value={editTags} onChange={(e) => setEditTags(e.target.value)} />
            </label>
            <label>
              <span>License</span>
              <input value={editLicense} onChange={(e) => setEditLicense(e.target.value)} />
            </label>
            <label>
              <span>Attribution</span>
              <input value={editAttribution} onChange={(e) => setEditAttribution(e.target.value)} />
            </label>
            {editingSticker.aiPrompt && (
              <div className="sticker-tray-editor-prompt-note">
                <span>AI Prompt:</span> {editingSticker.aiPrompt}
              </div>
            )}
          </div>
          <div className="sticker-tray-editor-occasions">
            <span>Occasions:</span>
            <div className="sticker-tray-occasion-pills">
              {STICKER_OCCASIONS.map((occ) => {
                const on = editOccasions.has(occ);
                return (
                  <button
                    key={occ}
                    type="button"
                    className={`sticker-occ-pill${on ? ' active' : ''}`}
                    onClick={() => {
                      setEditOccasions((prev) => {
                        const next = new Set(prev);
                        if (next.has(occ)) next.delete(occ);
                        else next.add(occ);
                        return next;
                      });
                    }}
                  >
                    {formatOccasionLabel(occ)}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="sticker-tray-editor-actions">
            <button type="button" className="notes-btn small" onClick={() => setEditingSticker(null)}>
              Cancel
            </button>
            <button type="submit" className="notes-btn small primary" disabled={savingMeta}>
              Save metadata
            </button>
          </div>
        </form>
      )}

      {/* PA-299: Remote Sticker Download Panel (Iconify + Openclipart, free licenses only) */}
      {tab === 'download' && (
        <div className="sticker-tray-remote-panel" data-testid="sticker-download-panel">
          <form className="sticker-tray-remote-form" onSubmit={(e) => void handleRemoteSearch(e)}>
            <select
              className="sticker-tray-select"
              aria-label="Remote sticker source"
              data-testid="sticker-download-source"
              value={remoteSource}
              onChange={(e) => {
                setRemoteSource(e.target.value as RemoteStickerSource);
                setRemoteResults(null);
              }}
            >
              <option value="iconify">Iconify (Free licenses)</option>
              <option value="openclipart">Openclipart (CC0 Public Domain)</option>
            </select>
            <input
              type="search"
              className="sticker-tray-search"
              placeholder="Search Iconify icons (e.g. lantern, airplane, cake)…"
              aria-label="Search remote stickers"
              data-testid="sticker-download-search"
              value={remoteQuery}
              onChange={(e) => setRemoteQuery(e.target.value)}
            />
            <button
              type="submit"
              className="notes-btn small primary"
              disabled={remoteSearching || !remoteQuery.trim()}
              data-testid="sticker-download-submit"
            >
              {remoteSearching ? 'Searching…' : 'Search'}
            </button>
          </form>
          <div className="sticker-tray-remote-meta">
            <span>Free-to-use licenses only (MIT, ISC, Apache-2.0, CC0, CC-BY, GPL/BSD). Sanitized SVGs via server allowlist.</span>
            {remoteResults && remoteResults.filteredOutNonFree > 0 && (
              <span data-testid="sticker-download-filtered-note">
                {' '}· Filtered out {remoteResults.filteredOutNonFree} non-free icon{remoteResults.filteredOutNonFree === 1 ? '' : 's'}.
              </span>
            )}
          </div>
          <div className="sticker-tray-grid-wrap">
            {remoteSearching ? (
              <div className="sticker-tray-empty">Searching {remoteSource}…</div>
            ) : !remoteResults ? (
              <div className="sticker-tray-empty">Enter a keyword above to search free-to-use icons.</div>
            ) : remoteResults.items.length === 0 ? (
              <div className="sticker-tray-empty">No free-to-use icons found for &ldquo;{remoteResults.query}&rdquo;.</div>
            ) : (
              <div className="sticker-tray-grid sticker-tray-remote-grid" role="list">
                {remoteResults.items.map((item) => {
                  const previewUrl =
                    item.source === 'iconify'
                      ? api.clipartRemotePreviewUrl({
                          source: 'iconify',
                          prefix: item.prefix ?? item.remoteId.split(':')[0] ?? '',
                          name: item.name,
                        })
                      : api.clipartRemotePreviewUrl({ source: 'openclipart', id: item.remoteId });
                  const addedSticker = downloadedByRemoteId[item.remoteId];
                  const isBusy = downloadingRemoteId === item.remoteId;
                  return (
                    <div
                      key={item.remoteId}
                      role="listitem"
                      className="sticker-card sticker-remote-card"
                      data-remote-id={item.remoteId}
                      data-remote-license={item.license}
                    >
                      <div className="sticker-remote-preview">
                        <img src={previewUrl} alt={item.title} loading="lazy" />
                      </div>
                      <span className="sticker-card-name" title={`${item.title} — ${item.collection}`}>
                        {item.title}
                      </span>
                      <span className="sticker-remote-license" title={item.attribution}>
                        {item.collection} · {item.license}
                      </span>
                      {addedSticker ? (
                        <button
                          type="button"
                          className="notes-btn small primary"
                          data-testid={`sticker-download-place-${item.remoteId}`}
                          onClick={() => void handleOneTapSticker(addedSticker)}
                        >
                          {mode === 'notebook' ? 'Place' : 'Insert'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="notes-btn small"
                          disabled={isBusy}
                          data-testid={`sticker-download-add-${item.remoteId}`}
                          onClick={() => void handleRemoteDownload(item)}
                        >
                          {isBusy ? 'Adding…' : 'Add'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* PA-299: AI Sticker Generation Panel */}
      {tab === 'generate' && (
        <div className="sticker-tray-generate-panel" data-testid="sticker-generate-panel">
          <div className="sticker-tray-generate-disclosure" data-testid="sticker-generate-disclosure">
            {genStatus ? (
              activeGenModelInfo ? (
                <span>
                  {activeGenModelInfo.modeLabel} via <strong>{activeGenModelInfo.label}</strong> (
                  {activeGenModelInfo.provider})
                  {effectiveGenMode === 'svg'
                    ? ' — generates a crisp transparent vector SVG using your configured chat model.'
                    : ` — ${genStatus.costDisclosure}`}
                </span>
              ) : (
                <span>{genStatus.costDisclosure}</span>
              )
            ) : (
              <span>Checking configured Sticker generation model…</span>
            )}
          </div>
          <form className="sticker-tray-generate-form" onSubmit={(e) => void handleGenerateSticker(e)}>
            <label className="sticker-tray-generate-field">
              <span>Describe your sticker</span>
              <textarea
                rows={2}
                placeholder="e.g. festive red Lunar New Year lantern with gold tassel"
                data-testid="sticker-generate-prompt"
                value={genPrompt}
                onChange={(e) => setGenPrompt(e.target.value)}
                required
              />
            </label>
            <div className="sticker-tray-generate-row">
              {genStatus && (genStatus.imageConfigured || genStatus.svgConfigured) && (
                <label className="sticker-tray-generate-field">
                  <span>Output format</span>
                  <select
                    data-testid="sticker-generate-mode"
                    value={effectiveGenMode ?? 'svg'}
                    onChange={(e) => setGenMode(e.target.value as StickerGenerationMode)}
                  >
                    {genStatus.svgConfigured && <option value="svg">Vector (SVG · chat model)</option>}
                    {genStatus.imageConfigured && <option value="image">Image (PNG · image model)</option>}
                  </select>
                </label>
              )}
              <label className="sticker-tray-generate-field">
                <span>Style preset</span>
                <select
                  data-testid="sticker-generate-style"
                  value={genStyle}
                  onChange={(e) => setGenStyle(e.target.value as StickerStylePreset)}
                >
                  {STICKER_STYLE_PRESETS.map((preset) => (
                    <option key={preset} value={preset}>
                      {STYLE_PRESET_LABELS[preset]}
                    </option>
                  ))}
                </select>
              </label>
              {effectiveGenMode !== 'svg' && (
                <label className="sticker-tray-autotag-toggle">
                  <input
                    type="checkbox"
                    data-testid="sticker-generate-remove-bg"
                    checked={genRemoveBg}
                    onChange={(e) => setGenRemoveBg(e.target.checked)}
                  />
                  <span>Remove background</span>
                </label>
              )}
            </div>
            <div className="sticker-tray-editor-occasions">
              <span>Occasions (optional):</span>
              <div className="sticker-tray-occasion-pills">
                {(['lunar-new-year', 'christmas', 'birthday', 'travel', 'halloween', 'thanksgiving-us', 'valentines', 'medical'] as StickerOccasion[]).map(
                  (occ) => {
                    const on = genOccasions.has(occ);
                    return (
                      <button
                        key={occ}
                        type="button"
                        className={`sticker-occ-pill${on ? ' active' : ''}`}
                        onClick={() => {
                          setGenOccasions((prev) => {
                            const next = new Set(prev);
                            if (next.has(occ)) next.delete(occ);
                            else next.add(occ);
                            return next;
                          });
                        }}
                      >
                        {formatOccasionLabel(occ)}
                      </button>
                    );
                  },
                )}
              </div>
            </div>
            <div className="sticker-tray-generate-actions">
              <button
                type="submit"
                className="notes-btn small primary"
                disabled={generating || !genPrompt.trim() || !canGenerateInSelectedMode}
                data-testid="sticker-generate-submit"
              >
                <Icon name="sparkles" size={13} />
                <span>{generating ? 'Generating…' : 'Generate sticker'}</span>
              </button>
            </div>
          </form>

          {lastGenerated && (
            <div className="sticker-tray-generated-result" data-testid="sticker-generate-result">
              <img src={api.clipartFileUrl(lastGenerated.id)} alt={lastGenerated.name} />
              <div className="sticker-tray-generated-info">
                <strong>{lastGenerated.name}</strong>
                <span>
                  Tags: {lastGenerated.tags.slice(0, 6).join(', ')}
                  {lastGenerated.occasions.length > 0 ? ` · Occasions: ${lastGenerated.occasions.join(', ')}` : ''}
                </span>
                <button
                  type="button"
                  className="notes-btn small primary"
                  data-testid="sticker-generate-place-btn"
                  onClick={() => void handleOneTapSticker(lastGenerated)}
                >
                  {mode === 'notebook' ? 'Tap to place on page' : 'Insert in note'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* One-tap Sticker Grid */}
      {(tab === 'all' || tab === 'favorites' || tab === 'recent') && (
      <div className="sticker-tray-grid-wrap">
        {loading && !data ? (
          <div className="sticker-tray-empty">Loading stickers…</div>
        ) : visibleStickers.length === 0 ? (
          <div className="sticker-tray-empty">No matching stickers found.</div>
        ) : (
          <div className="sticker-tray-grid" role="list">
            {visibleStickers.map((s) => {
              const isFav = favoriteSet.has(s.id);
              const imgUrl = api.clipartFileUrl(s.id);
              return (
                <div
                  key={s.id}
                  role="listitem"
                  className="sticker-card"
                  data-sticker-id={s.id}
                >
                  <button
                    type="button"
                    className="sticker-card-tap"
                    title={`${s.name}${s.occasions.length ? ` (${s.occasions.join(', ')})` : ''} — Tap to ${mode === 'notebook' ? 'place' : 'insert'}`}
                    data-testid={`sticker-tap-${s.id}`}
                    onClick={() => void handleOneTapSticker(s)}
                  >
                    <img src={imgUrl} alt={s.name} loading="lazy" />
                    <span className="sticker-card-name">{s.name}</span>
                  </button>
                  <div className="sticker-card-actions">
                    <button
                      type="button"
                      className={`sticker-card-icon-btn${isFav ? ' active' : ''}`}
                      aria-label={isFav ? `Unfavorite ${s.name}` : `Favorite ${s.name}`}
                      title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                      onClick={() => void handleToggleFavorite(s)}
                    >
                      <Icon name="star" size={12} />
                    </button>
                    <button
                      type="button"
                      className="sticker-card-icon-btn"
                      aria-label={`Edit metadata for ${s.name}`}
                      title="Edit tags / metadata"
                      onClick={() => openEditor(s)}
                    >
                      <Icon name="edit" size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}
    </div>
  );
}
