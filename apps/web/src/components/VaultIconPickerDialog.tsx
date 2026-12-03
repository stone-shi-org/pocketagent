import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isEmojiIcon,
  MAX_CUSTOM_ICON_SVG_BYTES,
  normalizeIconColor,
  type ResolvedVaultIcon,
  type VaultIconCatalogItem,
  type VaultIconsResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import {
  ICON_COLOR_SWATCHES,
  loadRecentIcons,
  recordRecentIcon,
  searchEmojiCatalog,
} from '../notes/emoji-catalog.js';
import {
  ensureLucideLoaded,
  isLucideLoaded,
  searchLucideIcons,
  subscribeLucideLoaded,
} from '../notes/lucide-icons.js';
import { Icon } from './Icon.js';
import { VaultIcon, type VaultSvgMap } from './VaultIcon.js';

type PickerTab = 'all' | 'lucide' | 'packs' | 'emoji' | 'custom';

export interface VaultIconPickerTarget {
  path: string;
  label: string;
  isDir: boolean;
  currentIcon: ResolvedVaultIcon | null;
}

interface Props {
  vaultId: string;
  target: VaultIconPickerTarget;
  iconsData: VaultIconsResponse | null;
  onSelect: (icon: string | null, color: string | null) => Promise<void>;
  onCustomIconsChanged?: () => Promise<void>;
  onClose: () => void;
}

/**
 * PA-205 (Notes v2 3): Responsive Icon Picker dialog (desktop modal + phone
 * sheet) for folders and files.
 *
 * Searches across bundled Lucide (`Li*`), the vault's read-only Iconize packs
 * (e.g. Simple Icons `Si*`), curated + arbitrary Unicode emojis, and uploaded
 * custom SVGs (`.pocketagent-notes/icons/`), with recent icons, color picker,
 * and remove action.
 */
export function VaultIconPickerDialog({
  vaultId,
  target,
  iconsData,
  onSelect,
  onCustomIconsChanged,
  onClose,
}: Props): JSX.Element {
  const api = useHostApi();
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<PickerTab>('all');
  const [selectedPackFilter, setSelectedPackFilter] = useState<string>('');
  const [selectedIcon, setSelectedIcon] = useState<string | null>(target.currentIcon?.icon ?? null);
  const [selectedColor, setSelectedColor] = useState<string | null>(target.currentIcon?.color ?? null);
  const [hexInput, setHexInput] = useState(target.currentIcon?.color ?? '');
  const [lucideTick, setLucideTick] = useState(0);
  const [recentIcons, setRecentIcons] = useState<string[]>(() =>
    loadRecentIcons(iconsData?.iconizeRecent ?? []),
  );

  // Server-queried vault packs + custom SVGs
  const [catalogItems, setCatalogItems] = useState<VaultIconCatalogItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [svgCache, setSvgCache] = useState<Record<string, { dataUrl: string; isMulticolor: boolean }>>(
    () => ({ ...(iconsData?.svgs ?? {}) }),
  );

  // Custom SVG upload state
  const [uploadName, setUploadName] = useState('');
  const [uploadSvgText, setUploadSvgText] = useState<string | null>(null);
  const [uploadFileName, setUploadFileName] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const svgCacheRef = useRef(svgCache);
  svgCacheRef.current = svgCache;

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (iconsData?.svgs) {
      setSvgCache((prev) => ({ ...iconsData.svgs, ...prev }));
    }
  }, [iconsData?.svgs]);

  useEffect(() => {
    if (!isLucideLoaded()) {
      const unsub = subscribeLucideLoaded(() => setLucideTick((t) => t + 1));
      void ensureLucideLoaded();
      return unsub;
    }
    return undefined;
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const packs = iconsData?.packs ?? [];
  const customIcons = iconsData?.customIcons ?? [];
  const hasPacks = packs.length > 0;

  // Query vault pack & custom icon catalog whenever search/tab/pack filter changes.
  useEffect(() => {
    if (activeTab === 'lucide' || activeTab === 'emoji') {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setCatalogLoading(true);
      const packArg =
        activeTab === 'custom'
          ? 'custom'
          : activeTab === 'packs'
            ? selectedPackFilter || undefined
            : undefined;
      void api
        .searchVaultIconCatalog(vaultId, {
          q: query.trim() || undefined,
          pack: packArg,
          limit: activeTab === 'all' ? 36 : 80,
        })
        .then(async (res) => {
          if (cancelled) return;
          setCatalogItems(res.items);
          const missingIds = res.items
            .map((item) => item.iconId)
            .filter((id) => !(id in svgCacheRef.current));
          if (missingIds.length > 0) {
            const batch = await api.getVaultIconSvgBatch(vaultId, {
              iconIds: missingIds.slice(0, 80),
            });
            if (!cancelled && Object.keys(batch.svgs).length > 0) {
              setSvgCache((prev) => ({ ...prev, ...batch.svgs }));
            }
          }
        })
        .catch(() => {
          // Non-fatal: Lucide & emoji remain searchable.
        })
        .finally(() => {
          if (!cancelled) setCatalogLoading(false);
        });
    }, 100);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, vaultId, query, activeTab, selectedPackFilter, customIcons.length]);

  const lucideResults = useMemo(() => {
    void lucideTick;
    if (activeTab !== 'all' && activeTab !== 'lucide') return [];
    return searchLucideIcons(query, activeTab === 'all' ? 40 : 96);
  }, [query, activeTab, lucideTick]);

  const emojiResults = useMemo(() => {
    if (activeTab !== 'all' && activeTab !== 'emoji') return [];
    const list = searchEmojiCatalog(query);
    return activeTab === 'all' ? list.slice(0, 32) : list;
  }, [query, activeTab]);

  // Allow pasting or typing ANY arbitrary Unicode emoji directly into the search bar.
  const directEmojiQuery = useMemo(() => {
    const trimmed = query.trim();
    return trimmed && isEmojiIcon(trimmed) ? trimmed : null;
  }, [query]);

  const packResults = useMemo(
    () => catalogItems.filter((item) => item.kind === 'pack'),
    [catalogItems],
  );
  const customResults = useMemo(
    () => catalogItems.filter((item) => item.kind === 'custom'),
    [catalogItems],
  );

  const mergedSvgs: VaultSvgMap = svgCache;

  const handleApply = async (iconToSave: string | null, colorToSave: string | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const cleanColor = iconToSave && colorToSave ? normalizeIconColor(colorToSave) : null;
      await onSelect(iconToSave, cleanColor);
      if (iconToSave) {
        setRecentIcons(recordRecentIcon(iconToSave));
      }
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Could not update icon.');
    } finally {
      setBusy(false);
    }
  };

  const handleChooseSvgFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_CUSTOM_ICON_SVG_BYTES) {
      setError(`SVG file is too large (max ${Math.round(MAX_CUSTOM_ICON_SVG_BYTES / 1024)} KiB).`);
      return;
    }
    try {
      const text = await file.text();
      setUploadSvgText(text);
      setUploadFileName(file.name);
      const suggested = file.name
        .replace(/\.svg$/i, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^[^a-zA-Z0-9]+/, '')
        .slice(0, 64);
      setUploadName(suggested || 'custom-icon');
      setError(null);
    } catch {
      setError('Could not read SVG file.');
    }
  };

  const handleUploadCustomSvg = async (): Promise<void> => {
    if (!uploadSvgText || !uploadName.trim()) return;
    setUploading(true);
    setError(null);
    try {
      const res = await api.uploadVaultCustomIcon(vaultId, {
        name: uploadName.trim(),
        svg: uploadSvgText,
      });
      setSvgCache((prev) => ({
        ...prev,
        [res.iconId]: { dataUrl: res.dataUrl, isMulticolor: res.isMulticolor },
      }));
      setSelectedIcon(res.iconId);
      setUploadSvgText(null);
      setUploadFileName(null);
      setUploadName('');
      await onCustomIconsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Could not upload SVG.');
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteCustomIcon = async (name: string, iconId: string): Promise<void> => {
    setError(null);
    try {
      await api.deleteVaultCustomIcon(vaultId, name);
      if (selectedIcon === iconId) {
        setSelectedIcon(null);
      }
      await onCustomIconsChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete custom icon.');
    }
  };

  const handleHexChange = (val: string): void => {
    setHexInput(val);
    const trimmed = val.trim();
    if (!trimmed) {
      setSelectedColor(null);
      return;
    }
    const normalized = normalizeIconColor(trimmed);
    if (normalized) {
      setSelectedColor(normalized);
    }
  };

  const showRecent = !query.trim() && activeTab === 'all' && recentIcons.length > 0;
  const fallbackKind = target.isDir ? 'folder' : 'file';

  return (
    <div
      className="dialog-backdrop notes-icon-picker-backdrop"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="dialog notes-icon-picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Choose icon for ${target.label}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="notes-icon-picker-header">
          <div className="notes-icon-picker-title-row">
            <span className="notes-icon-picker-preview" aria-hidden="true">
              <VaultIcon
                iconId={selectedIcon}
                color={selectedColor}
                svgs={mergedSvgs}
                fallback={fallbackKind}
                size={20}
              />
            </span>
            <div className="notes-icon-picker-title-text">
              <h2>Change icon</h2>
              <span className="notes-icon-picker-target" title={target.path}>
                {target.label}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={onClose}
            aria-label="Close icon picker"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="notes-icon-picker-search">
          <Icon name="search" size={15} className="notes-icon-picker-search-icon" />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Lucide, vault packs, emoji, or paste an emoji…"
            aria-label="Search icons"
          />
        </div>

        <div className="notes-icon-picker-tabs" role="tablist" aria-label="Icon categories">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'all'}
            className={`notes-icon-picker-tab${activeTab === 'all' ? ' active' : ''}`}
            onClick={() => setActiveTab('all')}
          >
            All
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'lucide'}
            className={`notes-icon-picker-tab${activeTab === 'lucide' ? ' active' : ''}`}
            onClick={() => setActiveTab('lucide')}
          >
            Lucide
          </button>
          {hasPacks && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'packs'}
              className={`notes-icon-picker-tab${activeTab === 'packs' ? ' active' : ''}`}
              onClick={() => setActiveTab('packs')}
            >
              Vault packs ({packs.length})
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'emoji'}
            className={`notes-icon-picker-tab${activeTab === 'emoji' ? ' active' : ''}`}
            onClick={() => setActiveTab('emoji')}
          >
            Emoji
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'custom'}
            className={`notes-icon-picker-tab${activeTab === 'custom' ? ' active' : ''}`}
            onClick={() => setActiveTab('custom')}
          >
            Custom{customIcons.length > 0 ? ` (${customIcons.length})` : ''}
          </button>
        </div>

        {activeTab === 'packs' && packs.length > 1 && (
          <div className="notes-icon-picker-pack-pills">
            <button
              type="button"
              className={`notes-icon-picker-pack-pill${selectedPackFilter === '' ? ' active' : ''}`}
              onClick={() => setSelectedPackFilter('')}
            >
              All packs
            </button>
            {packs.map((pack) => (
              <button
                key={pack.name}
                type="button"
                className={`notes-icon-picker-pack-pill${selectedPackFilter === pack.name ? ' active' : ''}`}
                onClick={() => setSelectedPackFilter(pack.name)}
              >
                {pack.name} ({pack.iconCount})
              </button>
            ))}
          </div>
        )}

        <div className="notes-icon-picker-color-bar">
          <span className="notes-icon-picker-color-label">Color</span>
          <div className="notes-icon-picker-swatches">
            <button
              type="button"
              className={`notes-icon-color-swatch default${selectedColor === null ? ' selected' : ''}`}
              onClick={() => {
                setSelectedColor(null);
                setHexInput('');
              }}
              title="Default theme color"
              aria-label="Default theme color"
            />
            {ICON_COLOR_SWATCHES.map((swatch) => (
              <button
                key={swatch.value}
                type="button"
                className={`notes-icon-color-swatch${selectedColor?.toLowerCase() === swatch.value.toLowerCase() ? ' selected' : ''}`}
                style={{ backgroundColor: swatch.value }}
                onClick={() => {
                  setSelectedColor(swatch.value);
                  setHexInput(swatch.value);
                }}
                title={swatch.label}
                aria-label={swatch.label}
              />
            ))}
          </div>
          <label className="notes-icon-color-custom" title="Custom color">
            <input
              type="color"
              value={selectedColor && /^#[0-9a-fA-F]{6}$/.test(selectedColor) ? selectedColor : '#3b82f6'}
              onChange={(e) => {
                setSelectedColor(e.target.value);
                setHexInput(e.target.value);
              }}
              aria-label="Pick custom color"
            />
          </label>
          <input
            type="text"
            className="notes-icon-color-hex"
            value={hexInput}
            onChange={(e) => handleHexChange(e.target.value)}
            placeholder="#hex"
            aria-label="Color hex value"
          />
        </div>

        {error && (
          <div className="notes-icon-picker-error" role="alert">
            {error}
          </div>
        )}

        <div className="notes-icon-picker-body">
          {directEmojiQuery && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">Use emoji</div>
              <div className="notes-icon-picker-grid">
                <button
                  type="button"
                  className={`notes-icon-picker-cell${selectedIcon === directEmojiQuery ? ' selected' : ''}`}
                  onClick={() => setSelectedIcon(directEmojiQuery)}
                  onDoubleClick={() => void handleApply(directEmojiQuery, selectedColor)}
                  title={directEmojiQuery}
                >
                  <VaultIcon iconId={directEmojiQuery} size={20} />
                </button>
              </div>
            </div>
          )}

          {showRecent && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">Recent</div>
              <div className="notes-icon-picker-grid">
                {recentIcons.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={`notes-icon-picker-cell${selectedIcon === id ? ' selected' : ''}`}
                    onClick={() => setSelectedIcon(id)}
                    onDoubleClick={() => void handleApply(id, selectedColor)}
                    title={id}
                    aria-label={id}
                  >
                    <VaultIcon iconId={id} color={selectedColor} svgs={mergedSvgs} size={20} />
                  </button>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'custom' && (
            <div className="notes-icon-picker-upload-box">
              <input
                ref={fileInputRef}
                type="file"
                accept=".svg,image/svg+xml"
                className="visually-hidden"
                onChange={(e) => void handleChooseSvgFile(e)}
              />
              <div className="notes-icon-picker-upload-row">
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                >
                  <Icon name="upload" size={14} />
                  <span>{uploadFileName ? `Selected: ${uploadFileName}` : 'Upload SVG…'}</span>
                </button>
                <span className="notes-icon-picker-upload-hint">
                  Stored sanitized in <code>.pocketagent-notes/icons/</code> (max 64 KiB)
                </span>
              </div>
              {uploadSvgText && (
                <div className="notes-icon-picker-upload-confirm">
                  <input
                    type="text"
                    value={uploadName}
                    onChange={(e) => setUploadName(e.target.value)}
                    placeholder="Icon name (e.g. team-logo)"
                    aria-label="Custom icon name"
                  />
                  <button
                    type="button"
                    className="notes-btn small primary"
                    disabled={uploading || !uploadName.trim()}
                    onClick={() => void handleUploadCustomSvg()}
                  >
                    {uploading ? 'Uploading…' : 'Save SVG'}
                  </button>
                </div>
              )}
            </div>
          )}

          {(activeTab === 'all' || activeTab === 'custom') && customResults.length > 0 && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">Custom SVGs</div>
              <div className="notes-icon-picker-grid">
                {customResults.map((item) => (
                  <div key={item.iconId} className="notes-icon-picker-custom-wrap">
                    <button
                      type="button"
                      className={`notes-icon-picker-cell${selectedIcon === item.iconId ? ' selected' : ''}`}
                      onClick={() => setSelectedIcon(item.iconId)}
                      onDoubleClick={() => void handleApply(item.iconId, selectedColor)}
                      title={item.iconId}
                      aria-label={item.name}
                    >
                      <VaultIcon iconId={item.iconId} color={selectedColor} svgs={mergedSvgs} size={20} />
                    </button>
                    {activeTab === 'custom' && (
                      <button
                        type="button"
                        className="notes-icon-picker-custom-del"
                        onClick={() => void handleDeleteCustomIcon(item.name, item.iconId)}
                        title={`Delete ${item.name}`}
                        aria-label={`Delete custom icon ${item.name}`}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {(activeTab === 'all' || activeTab === 'lucide') && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">
                Lucide{!isLucideLoaded() ? ' (loading…)' : ''}
              </div>
              {lucideResults.length === 0 ? (
                <div className="notes-icon-picker-empty">
                  {isLucideLoaded() ? 'No matching Lucide icons.' : 'Loading Lucide icons…'}
                </div>
              ) : (
                <div className="notes-icon-picker-grid">
                  {lucideResults.map((item) => (
                    <button
                      key={item.iconId}
                      type="button"
                      className={`notes-icon-picker-cell${selectedIcon === item.iconId ? ' selected' : ''}`}
                      onClick={() => setSelectedIcon(item.iconId)}
                      onDoubleClick={() => void handleApply(item.iconId, selectedColor)}
                      title={`${item.name} (${item.iconId})`}
                      aria-label={item.name}
                    >
                      <VaultIcon iconId={item.iconId} color={selectedColor} size={20} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {(activeTab === 'all' || activeTab === 'packs') && hasPacks && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">
                Vault Iconize packs{catalogLoading ? ' (loading…)' : ''}
              </div>
              {packResults.length === 0 ? (
                <div className="notes-icon-picker-empty">
                  {catalogLoading ? 'Searching vault icon packs…' : 'No matching icons in vault packs.'}
                </div>
              ) : (
                <div className="notes-icon-picker-grid">
                  {packResults.map((item) => (
                    <button
                      key={item.iconId}
                      type="button"
                      className={`notes-icon-picker-cell${selectedIcon === item.iconId ? ' selected' : ''}`}
                      onClick={() => setSelectedIcon(item.iconId)}
                      onDoubleClick={() => void handleApply(item.iconId, selectedColor)}
                      title={`${item.iconId} (${item.pack})`}
                      aria-label={item.iconId}
                    >
                      <VaultIcon iconId={item.iconId} color={selectedColor} svgs={mergedSvgs} size={20} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {(activeTab === 'all' || activeTab === 'emoji') && (
            <div className="notes-icon-picker-section">
              <div className="notes-icon-picker-section-title">Emoji</div>
              {emojiResults.length === 0 ? (
                <div className="notes-icon-picker-empty">
                  No matching emoji in list — paste any Unicode emoji in the search box above.
                </div>
              ) : (
                <div className="notes-icon-picker-grid">
                  {emojiResults.map((item) => (
                    <button
                      key={item.emoji}
                      type="button"
                      className={`notes-icon-picker-cell${selectedIcon === item.emoji ? ' selected' : ''}`}
                      onClick={() => setSelectedIcon(item.emoji)}
                      onDoubleClick={() => void handleApply(item.emoji, null)}
                      title={item.label}
                      aria-label={item.label}
                    >
                      <VaultIcon iconId={item.emoji} size={20} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'custom' && customResults.length === 0 && !uploadSvgText && (
            <div className="notes-icon-picker-empty">
              No custom SVGs uploaded yet. Upload an SVG above to sync it with this vault.
            </div>
          )}
        </div>

        <div className="notes-icon-picker-footer">
          {target.currentIcon && (
            <button
              type="button"
              className="notes-btn small danger"
              disabled={busy}
              onClick={() => void handleApply(null, null)}
            >
              Remove icon
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="notes-btn small" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="notes-btn small primary"
            disabled={busy || !selectedIcon}
            onClick={() => void handleApply(selectedIcon, selectedColor)}
          >
            {busy ? 'Saving…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  );
}
