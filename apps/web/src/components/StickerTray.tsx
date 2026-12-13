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
  type ClipartImportResponse,
  type ClipartListResponse,
  type ClipartSticker,
  type StageStickerInVaultResponse,
  type StickerOccasion,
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
  const [tab, setTab] = useState<'all' | 'favorites' | 'recent'>('all');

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
        </div>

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

      {/* One-tap Sticker Grid */}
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
    </div>
  );
}
