import { useEffect, useState } from 'react';
import {
  BUNDLED_ICON_PREFIX_MAP,
  isEmojiIcon,
  normalizeIconColor,
  splitIconizeName,
  type BundledIconKind,
  type ResolvedVaultIcon,
} from '@pocketagent/protocol';
import {
  ensureBundledPackLoaded,
  getBundledIconDataUrl,
  isBundledPackLoaded,
  subscribeBundledPackLoaded,
} from '../notes/bundled-icons.js';
import { Icon, type IconName } from './Icon.js';

export type VaultSvgMap = Readonly<Record<string, { dataUrl: string; isMulticolor: boolean }>>;

export interface VaultIconProps {
  /** Resolved icon descriptor from `VaultIconsResponse.icons[path]`, or null/undefined for default. */
  icon?: ResolvedVaultIcon | null;
  /**
   * Optional raw icon ID for picker previews (e.g. `LiArchive`, `SiGoogle`, `🚀`, `custom:logo`).
   * Used when `icon` is not supplied.
   */
  iconId?: string | null;
  /** Optional tint color override (used alongside `iconId`). */
  color?: string | null;
  /** Preloaded sanitized SVG data URLs (`VaultIconsResponse.svgs` or picker batch cache). */
  svgs?: VaultSvgMap | null;
  /** Default built-in `Icon` name when no custom/Iconize icon is set (e.g. `'folder'` or `'file'`). */
  fallback?: IconName;
  /** Pixel size of the square icon box (default `15`). */
  size?: number;
  className?: string;
  /** Optional accessible title/tooltip. */
  title?: string;
}

/**
 * PA-205 (Notes v2 3): Safe vault icon renderer.
 *
 * Security invariant: NEVER injects untrusted SVG markup into the DOM.
 * - Emojis render as plain text inside a `<span>`.
 * - Monochrome SVG icons (bundled Lucide, Iconize packs, custom SVGs, or any
 *   SVG with an explicit tint `color`) render via CSS `mask-image: url("data:image/svg+xml;...")`
 *   so they inherit `currentColor` or the chosen tint color while executing zero
 *   scripts or event handlers under `img-src 'self' data:` CSP.
 * - Multicolor custom/pack SVGs with no tint override render via
 *   `<img src="data:image/svg+xml;..." />`, which likewise executes no script.
 * - Missing icon packs (`kind === 'missing'`) fall back quietly to a generic
 *   built-in icon — never a broken image or error banner.
 */
export function VaultIcon({
  icon,
  iconId,
  color,
  svgs,
  fallback = 'file',
  size = 15,
  className,
  title,
}: VaultIconProps): JSX.Element {
  const [, setLucideReadyTick] = useState(0);

  const effectiveId = icon?.icon ?? iconId ?? null;
  const effectiveColor = normalizeIconColor(icon?.color ?? color ?? null);

  const inferredKind = ((): ResolvedVaultIcon['kind'] | null => {
    if (icon) return icon.kind;
    if (!effectiveId) return null;
    if (isEmojiIcon(effectiveId)) return 'emoji';
    if (svgs && effectiveId in svgs) return 'pack';
    const split = splitIconizeName(effectiveId);
    const bundled = split ? BUNDLED_ICON_PREFIX_MAP[split.prefix.toLowerCase()] : undefined;
    if (bundled) return bundled.kind;
    return 'missing';
  })();

  const bundledKind: BundledIconKind | null =
    inferredKind === 'lucide' ||
    inferredKind === 'phosphor' ||
    inferredKind === 'remix' ||
    inferredKind === 'simple'
      ? inferredKind
      : null;

  const needsBundledLoad = bundledKind !== null && !isBundledPackLoaded(bundledKind);
  useEffect(() => {
    if (!bundledKind || !needsBundledLoad) return;
    const unsub = subscribeBundledPackLoaded(bundledKind, () => setLucideReadyTick((t) => t + 1));
    void ensureBundledPackLoaded(bundledKind);
    return unsub;
  }, [bundledKind, needsBundledLoad]);

  const cls = className ? `vault-icon ${className}` : 'vault-icon';

  if (!effectiveId || !inferredKind) {
    return <Icon name={fallback} size={size} className={className} />;
  }

  if (inferredKind === 'emoji') {
    return (
      <span
        className={`${cls} vault-icon--emoji`}
        style={{
          width: size,
          height: size,
          fontSize: Math.max(11, Math.round(size * 0.88)),
          lineHeight: 1,
        }}
        aria-hidden="true"
        title={title}
        data-vault-icon-kind="emoji"
      >
        {effectiveId}
      </span>
    );
  }

  if (bundledKind) {
    const dataUrl = getBundledIconDataUrl(bundledKind, effectiveId);
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/svg+xml;')) {
      return (
        <span
          className={`${cls} vault-icon--mask`}
          style={{
            width: size,
            height: size,
            backgroundColor: effectiveColor ?? 'currentColor',
            WebkitMaskImage: `url("${dataUrl}")`,
            maskImage: `url("${dataUrl}")`,
          }}
          aria-hidden="true"
          title={title}
          data-vault-icon-kind={bundledKind}
          data-vault-icon-id={effectiveId}
        />
      );
    }
    // Still loading or unknown icon name -> quiet generic fallback.
    return <Icon name={fallback} size={size} className={className} />;
  }

  if (inferredKind === 'pack' || inferredKind === 'custom') {
    const svgEntry = svgs?.[effectiveId];
    if (svgEntry && svgEntry.dataUrl.startsWith('data:image/svg+xml;')) {
      // Render multicolor SVGs without a tint override via `<img src="data:...">`
      // so brand/custom colors remain intact; otherwise render via CSS `mask-image`
      // so the icon tints cleanly with `currentColor` or the user's chosen color.
      if (svgEntry.isMulticolor && !effectiveColor) {
        return (
          <img
            src={svgEntry.dataUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            width={size}
            height={size}
            className={`${cls} vault-icon--img`}
            style={{ width: size, height: size }}
            title={title}
            data-vault-icon-kind={inferredKind}
            data-vault-icon-id={effectiveId}
          />
        );
      }
      return (
        <span
          className={`${cls} vault-icon--mask`}
          style={{
            width: size,
            height: size,
            backgroundColor: effectiveColor ?? 'currentColor',
            WebkitMaskImage: `url("${svgEntry.dataUrl}")`,
            maskImage: `url("${svgEntry.dataUrl}")`,
          }}
          aria-hidden="true"
          title={title}
          data-vault-icon-kind={inferredKind}
          data-vault-icon-id={effectiveId}
        />
      );
    }
    // Unloaded or missing SVG -> quiet generic fallback, never broken image.
    return <Icon name={fallback} size={size} className={className} />;
  }

  // `kind === 'missing'` (e.g. vault clone lacks downloaded Iconize pack):
  // show a generic icon quietly with optional tint color, never an error.
  if (effectiveColor) {
    return (
      <span
        className={`${cls} vault-icon--fallback`}
        style={{ color: effectiveColor, width: size, height: size }}
        aria-hidden="true"
        title={title}
        data-vault-icon-kind="missing"
      >
        <Icon name={fallback} size={size} />
      </span>
    );
  }
  return (
    <span
      className={`${cls} vault-icon--fallback`}
      style={{ width: size, height: size }}
      aria-hidden="true"
      title={title}
      data-vault-icon-kind="missing"
    >
      <Icon name={fallback} size={size} />
    </span>
  );
}
