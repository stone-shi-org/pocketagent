import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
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
  type StickerOccasion,
  type StickerStylePreset,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

export interface StickerTrayProps {
  api?: ApiClient;
  vaultId: string;
  mode: 'notebook' | 'text-note';
  open: boolean;
  onClose: () => void;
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
  vaultId,
  mode,
  open,
  onClose,
  onSelectForNotebook,
  onInsertInTextNote,
}: StickerTrayProps): JSX.Element | null {
  const hostApi = useHostApi();
  const api = apiProp ?? hostApi;
  const [data, setData] = useState<ClipartListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [occasionFilter, setOccasionFilter] = useState<StickerOccasion | ''>('');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [tab, setTab] = useState<'all' | 'favorites' | 'recent' | 'download' | 'generate'>('all');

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
  const [genOccasions, setGenOccasions] = useState<Set<StickerOccasion>>(new Set());
  const [genRemoveBg, setGenRemoveBg] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [lastGenerated, setLastGenerated] = useState<ClipartSticker | null>(null);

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
            ...(categoryFilter ? { category: categoryFilter } : {}),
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
    [api, query, occasionFilter, categoryFilter],
  );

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

  const visibleStickers = useMemo(() => {
    const all = data?.stickers ?? [];
    if (tab === 'favorites') return all.filter((s) => favoriteSet.has(s.id));
    if (tab === 'recent') return recentStickers;
    return all;
  }, [data?.stickers, tab, favoriteSet, recentStickers]);

  if (!open) return null;

  const handleOneTapSticker = async (sticker: ClipartSticker): Promise<void> => {
    setError(null);
    // Record recents in background
    void api.updateClipartPrefs({ recentId: sticker.id }).then((prefs) => {
      setData((prev) =>
        prev ? { ...prev, recentIds: prefs.recentIds, favoriteIds: prefs.favoriteIds } : prev,
      );
    }).catch(() => {});

    if (mode === 'notebook') {
      onSelectForNotebook?.(sticker);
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
        ...(genOccasions.size > 0 ? { occasions: [...genOccasions] } : {}),
        removeBackground: genRemoveBg,
        autoTag: autoTagOnImport,
      });
      setLastGenerated(res.sticker);
      setStatusMsg(
        `Generated "${res.sticker.name}" via ${res.modelLabel}${res.backgroundRemoved ? ' (transparent PNG)' : ''} — added to library`,
      );
      await loadStickers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sticker generation failed.');
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="sticker-tray" data-testid="sticker-tray" role="region" aria-label="Sticker library tray">
      <div className="sticker-tray-head">
        <div className="sticker-tray-title">
          <Icon name="sparkles" size={14} />
          <strong>Stickers</strong>
          <span className="sticker-tray-hint">
            {mode === 'notebook' ? 'Tap once to place on page' : 'Tap once to insert inline'}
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
          <button
            type="button"
            className="notes-btn small icon-only"
            aria-label="Close sticker tray"
            data-testid="sticker-tray-close"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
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
              genStatus.configured ? (
                <span>
                  Model: <strong>{genStatus.modelLabel}</strong> ({genStatus.providerLabel}) — {genStatus.costDisclosure}
                </span>
              ) : (
                <span>{genStatus.costDisclosure}</span>
              )
            ) : (
              <span>Checking configured Sticker image model…</span>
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
              <label className="sticker-tray-autotag-toggle">
                <input
                  type="checkbox"
                  data-testid="sticker-generate-remove-bg"
                  checked={genRemoveBg}
                  onChange={(e) => setGenRemoveBg(e.target.checked)}
                />
                <span>Remove background</span>
              </label>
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
                disabled={generating || !genPrompt.trim() || (genStatus !== null && !genStatus.configured)}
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
