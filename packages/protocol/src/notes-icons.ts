import { z } from 'zod';

/**
 * PA-205 (Notes v2 3): Folder and file icons, Iconize v2.14.7 compatible.
 *
 * Shared DTOs, Iconize prefix/naming helpers, strict allowlist SVG sanitizer,
 * and byte-preserving YAML frontmatter icon splicer.
 */

export const VAULT_CUSTOM_ICONS_DIR = '.pocketagent-notes/icons';
export const MAX_CUSTOM_ICON_SVG_BYTES = 64 * 1024;
export const MAX_ICONIZE_DATA_BYTES = 1024 * 1024;
export const MAX_ICONIZE_PACK_SVG_BYTES = 128 * 1024;
export const MAX_ICONIZE_PACK_ZIP_BYTES = 25 * 1024 * 1024;
export const CUSTOM_ICON_PREFIX = 'custom:';
export const CUSTOM_ICON_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const DEFAULT_ICONIZE_ICON_PACKS_PATH = '.obsidian/icons';
export const DEFAULT_ICON_FRONTMATTER_FIELD = 'icon';
export const DEFAULT_ICON_COLOR_FRONTMATTER_FIELD = 'iconColor';

export const ResolvedVaultIconSource = z.enum([
  'frontmatter',
  'vault_config',
  'iconize',
  'iconize_rule',
]);
export type ResolvedVaultIconSource = z.infer<typeof ResolvedVaultIconSource>;

export const ResolvedVaultIconKind = z.enum([
  'emoji',
  'lucide',
  'phosphor',
  'remix',
  'simple',
  'pack',
  'custom',
  'missing',
]);
export type ResolvedVaultIconKind = z.infer<typeof ResolvedVaultIconKind>;

export type BundledIconKind = 'lucide' | 'phosphor' | 'remix' | 'simple';

/**
 * Iconize prefixes resolved from built-in lazy-loaded `@iconify-json/*` packs
 * when a vault does not supply a local `.obsidian/icons/` pack of its own.
 */
export const BUNDLED_ICON_PREFIX_MAP: Readonly<
  Record<string, { kind: BundledIconKind; pack: string }>
> = {
  li: { kind: 'lucide', pack: 'lucide-icons' },
  ph: { kind: 'phosphor', pack: 'phosphor' },
  ri: { kind: 'remix', pack: 'remix-icons' },
  si: { kind: 'simple', pack: 'simple-icons' },
};

export const ResolvedVaultIcon = z.object({
  /** Icon identifier: e.g. `LiArchive`, `SiGoogle`, `custom:logo`, or an emoji `🚀`. */
  icon: z.string().min(1).max(200),
  /** Optional tint color (validated CSS color such as `#4f8cff`), or `null` for theme default. */
  color: z.string().max(64).nullable(),
  source: ResolvedVaultIconSource,
  kind: ResolvedVaultIconKind,
  /** Pack folder/zip name when `kind === 'pack'` (e.g. `simple-icons`), else `null`. */
  pack: z.string().nullable(),
});
export type ResolvedVaultIcon = z.infer<typeof ResolvedVaultIcon>;

export const VaultIconPackSummary = z.object({
  name: z.string(),
  prefix: z.string(),
  iconCount: z.number().int().nonnegative(),
  source: z.enum(['directory', 'zip', 'mixed']),
});
export type VaultIconPackSummary = z.infer<typeof VaultIconPackSummary>;

export const VaultCustomIconSummary = z.object({
  name: z.string(),
  iconId: z.string(),
  sizeBytes: z.number().int().nonnegative(),
});
export type VaultCustomIconSummary = z.infer<typeof VaultCustomIconSummary>;

export const VaultIconsResponse = z.object({
  vaultId: z.string(),
  /** Effective resolved icons keyed by vault-relative POSIX path (files and folders). */
  icons: z.record(z.string(), ResolvedVaultIcon),
  /** Preloaded sanitized SVGs (data URLs) for referenced pack & custom icons so first paint needs 1 request. */
  svgs: z.record(
    z.string(),
    z.object({
      dataUrl: z.string(),
      isMulticolor: z.boolean(),
    }),
  ),
  /** Iconize packs discovered under `iconPacksPath` (strictly read-only). */
  packs: z.array(VaultIconPackSummary),
  /** Custom SVGs uploaded to `.pocketagent-notes/icons/`. */
  customIcons: z.array(VaultCustomIconSummary),
  /** Active frontmatter property names (defaults to `icon` / `iconColor`; respects Iconize settings). */
  frontmatterFields: z.object({
    icon: z.string(),
    color: z.string(),
  }),
  /** Recently used icon IDs read from Iconize `data.json` (read-only seed). */
  iconizeRecent: z.array(z.string()),
  hasIconizeConfig: z.boolean(),
});
export type VaultIconsResponse = z.infer<typeof VaultIconsResponse>;

export const VaultIconCatalogItem = z.object({
  iconId: z.string(),
  name: z.string(),
  pack: z.string(),
  kind: z.enum(['pack', 'custom']),
});
export type VaultIconCatalogItem = z.infer<typeof VaultIconCatalogItem>;

export const VaultIconCatalogResponse = z.object({
  vaultId: z.string(),
  items: z.array(VaultIconCatalogItem),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type VaultIconCatalogResponse = z.infer<typeof VaultIconCatalogResponse>;

export const VaultIconSvgBatchRequest = z.object({
  iconIds: z.array(z.string().trim().min(1).max(200)).min(1).max(120),
});
export type VaultIconSvgBatchRequest = z.infer<typeof VaultIconSvgBatchRequest>;

export const VaultIconSvgBatchResponse = z.object({
  svgs: z.record(
    z.string(),
    z.object({
      dataUrl: z.string(),
      isMulticolor: z.boolean(),
    }),
  ),
});
export type VaultIconSvgBatchResponse = z.infer<typeof VaultIconSvgBatchResponse>;

export const UploadCustomIconRequest = z.object({
  name: z.string().trim().min(1).max(64),
  svg: z.string().min(1).max(MAX_CUSTOM_ICON_SVG_BYTES),
});
export type UploadCustomIconRequest = z.infer<typeof UploadCustomIconRequest>;

export const UploadCustomIconResponse = z.object({
  name: z.string(),
  iconId: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  dataUrl: z.string(),
  isMulticolor: z.boolean(),
});
export type UploadCustomIconResponse = z.infer<typeof UploadCustomIconResponse>;

export const SetNoteFileIconRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  /** Icon identifier to set, or `null` to remove the file's icon. */
  icon: z.string().trim().min(1).max(200).nullable(),
  /** Optional color string, or `null` to clear. */
  color: z.string().trim().min(1).max(64).nullable().optional(),
  /** Optional optimistic-concurrency SHA-256 of the note when modifying frontmatter. */
  baseVersion: z.string().trim().min(8).max(128).optional(),
});
export type SetNoteFileIconRequest = z.infer<typeof SetNoteFileIconRequest>;

export const SetNoteFileIconResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  version: z.string().nullable(),
  icon: ResolvedVaultIcon.nullable(),
});
export type SetNoteFileIconResponse = z.infer<typeof SetNoteFileIconResponse>;

// ---------------------------------------------------------------------------
// Iconize v2.14.7 naming & prefix helpers
// ---------------------------------------------------------------------------

/**
 * Exact prefix algorithm from Iconize v2.14.7 (`src/icon-pack-manager.ts`).
 * - `lucide-icons` -> `Li`
 * - `simple-icons` -> `Si`
 * - `font-awesome-solid` -> `Fas`
 * - `font-awesome-brands` -> `Fab`
 * - `remix-icons` -> `Ri`
 * - `boxicons` -> `Bo`
 */
export function createIconPackPrefix(iconPackName: string): string {
  const trimmed = iconPackName.trim();
  if (!trimmed) return '';
  if (trimmed.includes('-')) {
    const parts = trimmed.split('-').filter((p) => p.length > 0);
    if (parts.length === 0) return '';
    let result = parts[0]!.charAt(0).toUpperCase();
    for (let i = 1; i < parts.length; i++) {
      result += parts[i]!.charAt(0).toLowerCase();
    }
    return result;
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.charAt(1).toLowerCase();
}

/**
 * Exact icon filename normalizer from Iconize v2.14.7 (`getNormalizedName`):
 * strips a trailing `.svg`, splits on spaces/hyphens/underscores, and PascalCases.
 * E.g. `arrow-right.svg` -> `ArrowRight`, `google.svg` -> `Google`.
 */
export function getNormalizedIconName(raw: string): string {
  const withoutExt = raw.replace(/\.svg$/i, '');
  return withoutExt
    .split(/[ \-_]+/g)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * Splits an Iconize prefixed icon identifier into `{ prefix, name }` matching
 * Iconize v2.14.7's `nextIdentifier` rule (first uppercase letter or digit after
 * index 0 begins the icon name).
 * E.g. `LiArchive` -> `{ prefix: 'Li', name: 'Archive' }`,
 *      `FasHashtag` -> `{ prefix: 'Fas', name: 'Hashtag' }`,
 *      `Si3m` -> `{ prefix: 'Si', name: '3m' }`.
 */
export function splitIconizeName(iconName: string): { prefix: string; name: string } | null {
  const trimmed = iconName.trim();
  if (trimmed.length < 2) return null;
  const matchIdx = trimmed.slice(1).search(/[A-Z0-9]/);
  if (matchIdx < 0) return null;
  const splitAt = matchIdx + 1;
  const prefix = trimmed.slice(0, splitAt);
  const name = trimmed.slice(splitAt);
  if (!prefix || !name) return null;
  return { prefix, name };
}

/**
 * Converts a PascalCase Lucide icon name (after stripping `Li`) to kebab-case
 * matching `@iconify-json/lucide` keys.
 * E.g. `Archive` -> `archive`, `ArrowUpRight` -> `arrow-up-right`,
 *      `Heading1` -> `heading-1`, `AArrowDown` -> `a-arrow-down`.
 */
export function lucidePascalToKebab(pascalName: string): string {
  return pascalName
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-zA-Z])(\d)/g, '$1-$2')
    .replace(/(\d)([A-Za-z])/g, '$1-$2')
    .toLowerCase();
}

const EMOJI_TEST_RE =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)(?:\uFE0E|\uFE0F|\u200D|[\u{1F3FB}-\u{1F3FF}]|\p{Extended_Pictographic}|\p{Regional_Indicator})*$/u;

/**
 * True when `value` is a Unicode emoji (including ZWJ sequences, skin tones,
 * flags, and keycaps) rather than an Iconize prefixed name or `custom:` ID.
 */
export function isEmojiIcon(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return false;
  return EMOJI_TEST_RE.test(trimmed);
}

export function isCustomIconId(iconId: string): boolean {
  return iconId.startsWith(CUSTOM_ICON_PREFIX) && CUSTOM_ICON_NAME_RE.test(iconId.slice(CUSTOM_ICON_PREFIX.length));
}

export function customIconNameFromId(iconId: string): string | null {
  if (!iconId.startsWith(CUSTOM_ICON_PREFIX)) return null;
  const name = iconId.slice(CUSTOM_ICON_PREFIX.length);
  return CUSTOM_ICON_NAME_RE.test(name) ? name : null;
}

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_BARE_HEX_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SAFE_RGB_HSL_RE =
  /^(?:rgba?\(\s*\d{1,3}%?\s*[, ]\s*\d{1,3}%?\s*[, ]\s*\d{1,3}%?(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*[, ]\s*\d{1,3}%\s*[, ]\s*\d{1,3}%(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\))$/i;
const SAFE_CSS_NAMED_COLOR_RE = /^[a-zA-Z]{3,24}$/;

/** Validates a CSS color value safely (no `;`, `{`, `}`, `url(`, quotes, etc.). */
export function isValidIconColor(color: string): boolean {
  const trimmed = color.trim();
  if (!trimmed || trimmed.length > 64) return false;
  return (
    SAFE_HEX_COLOR_RE.test(trimmed) ||
    SAFE_RGB_HSL_RE.test(trimmed) ||
    SAFE_CSS_NAMED_COLOR_RE.test(trimmed)
  );
}

/**
 * Normalizes an icon color from frontmatter, `vault.json`, or Iconize `data.json`.
 * Iconize accepts bare 6-digit hex strings without `#` in frontmatter; we normalize
 * those to `#rrggbb`. Returns `null` for empty or unsafe values.
 */
export function normalizeIconColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (SAFE_HEX_COLOR_RE.test(trimmed)) return trimmed;
  if (SAFE_BARE_HEX_RE.test(trimmed)) return `#${trimmed}`;
  if (SAFE_RGB_HSL_RE.test(trimmed)) return trimmed;
  if (SAFE_CSS_NAMED_COLOR_RE.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    // Reject CSS keywords that aren't meaningful icon tint colors.
    if (lower === 'none' || lower === 'null' || lower === 'inherit' || lower === 'initial' || lower === 'unset') {
      return null;
    }
    return trimmed;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Strict allowlist SVG sanitizer (defense-in-depth for untrusted vault SVGs)
// ---------------------------------------------------------------------------

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'defs',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'stop',
  'symbol',
  'use',
  'title',
  'desc',
]);

/** Elements whose entire inner text/subtree must be discarded before allowlist filtering. */
const DROP_SUBTREE_TAGS = [
  'script',
  'style',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'handler',
  'listener',
  'audio',
  'video',
  'form',
  'animate',
  'animatemotion',
  'animatetransform',
  'animatecolor',
  'set',
  'discard',
  'feimage',
  'image',
  'meta',
  'link',
  'base',
];

const ALLOWED_SVG_ATTRS = new Set([
  'xmlns',
  'xmlns:xlink',
  'viewbox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'opacity',
  'transform',
  'id',
  'class',
  'role',
  'aria-hidden',
  'clip-path',
  'clip-rule',
  'mask',
  'preserveaspectratio',
  'gradientunits',
  'gradienttransform',
  'spreadmethod',
  'offset',
  'stop-color',
  'stop-opacity',
  'fx',
  'fy',
  'fr',
  'href',
  'xlink:href',
  'vector-effect',
  'paint-order',
  'color',
  'display',
  'visibility',
]);

const UNSAFE_ATTR_VALUE_RE =
  /(?:javascript\s*:|vbscript\s*:|data\s*:|expression\s*\(|@import|https?:|\/\/)/i;
const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.-]*$/;
const SAFE_URL_REF_RE = /^url\(\s*#[A-Za-z_][A-Za-z0-9_.-]*\s*\)$/;

function decodeMinimalEntities(val: string): string {
  return val
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10) || 0))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function escapeXmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeAttribute(
  rawName: string,
  rawValue: string,
  observedColors: Set<string>,
): { name: string; value: string } | null {
  const lower = rawName.toLowerCase();
  if (lower.startsWith('on')) return null;
  if (!ALLOWED_SVG_ATTRS.has(lower)) return null;

  const decoded = decodeMinimalEntities(rawValue).replace(/\0/g, '').trim();

  if (lower === 'xmlns') {
    return decoded === 'http://www.w3.org/2000/svg'
      ? { name: 'xmlns', value: 'http://www.w3.org/2000/svg' }
      : null;
  }
  if (lower === 'xmlns:xlink') {
    return decoded === 'http://www.w3.org/1999/xlink'
      ? { name: 'xmlns:xlink', value: 'http://www.w3.org/1999/xlink' }
      : null;
  }
  if (lower === 'href' || lower === 'xlink:href') {
    // Allow internal `#id` references only (e.g. gradients or `<use href="#shape">`); reject all external URLs.
    return SAFE_LOCAL_FRAGMENT_RE.test(decoded) ? { name: lower, value: decoded } : null;
  }
  if (lower === 'clip-path' || lower === 'mask') {
    if (decoded === 'none' || SAFE_URL_REF_RE.test(decoded)) {
      return { name: lower, value: decoded };
    }
    return null;
  }

  // Reject any URL/script/protocol payload in all remaining attributes.
  if (UNSAFE_ATTR_VALUE_RE.test(decoded)) {
    return null;
  }
  if (/url\s*\(/i.test(decoded) && !SAFE_URL_REF_RE.test(decoded)) {
    return null;
  }

  if (lower === 'fill' || lower === 'stroke' || lower === 'stop-color') {
    const c = decoded.toLowerCase();
    if (
      c &&
      c !== 'none' &&
      c !== 'currentcolor' &&
      c !== 'transparent' &&
      c !== 'inherit' &&
      !c.startsWith('url(')
    ) {
      observedColors.add(c);
    }
  }

  // Preserve canonical casing for viewBox and camelCase SVG attributes.
  const canonicalName =
    lower === 'viewbox'
      ? 'viewBox'
      : lower === 'preserveaspectratio'
        ? 'preserveAspectRatio'
        : lower === 'gradientunits'
          ? 'gradientUnits'
          : lower === 'gradienttransform'
            ? 'gradientTransform'
            : lower === 'spreadmethod'
              ? 'spreadMethod'
              : rawName;

  return { name: canonicalName, value: decoded };
}

export type SanitizeIconSvgResult =
  | { ok: true; svg: string; isMulticolor: boolean }
  | { ok: false; error: string };

/**
 * Sanitizes an untrusted SVG string using a strict SVG element + attribute allowlist:
 * - Strips XML processing instructions, DOCTYPE/ENTITY declarations, comments, CDATA.
 * - Drops `<script>`, `<style>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`,
 *   `<animate*>`, `<set>`, `<image>`, `<feImage>`, and their subtrees.
 * - Strips all `on*` event handler attributes and all external references (`http:`, `https:`,
 *   `//`, `javascript:`, `vbscript:`, `data:`, external `url(...)`).
 * - Ensures a root `<svg xmlns="http://www.w3.org/2000/svg" ...>` with a valid `viewBox`.
 */
export function sanitizeIconSvg(
  rawInput: string,
  maxBytes = MAX_ICONIZE_PACK_SVG_BYTES,
): SanitizeIconSvgResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: 'SVG content must be a string.' };
  }
  const byteLen = new TextEncoder().encode(rawInput).byteLength;
  if (byteLen === 0) {
    return { ok: false, error: 'SVG file is empty.' };
  }
  if (byteLen > maxBytes) {
    return { ok: false, error: `SVG exceeds maximum size of ${maxBytes} bytes.` };
  }

  let src = rawInput.replace(/^\uFEFF/, '').replace(/\0/g, '');
  // Strip comments, CDATA, XML declarations / processing instructions, and DOCTYPE/ENTITY.
  src = src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)[\s\S]*?>/gi, '');

  // Drop dangerous container elements and their subtrees iteratively (fixed-point prevents nested bypasses).
  for (let pass = 0; pass < 4; pass++) {
    const before = src;
    for (const tag of DROP_SUBTREE_TAGS) {
      const pairRe = new RegExp(
        `<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*>[\\s\\S]*?<\\/(?:[a-zA-Z0-9_-]+:)?${tag}\\s*>`,
        'gi',
      );
      const selfRe = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tag}\\b[^>]*\\/?>`, 'gi');
      src = src.replace(pairRe, '').replace(selfRe, '');
    }
    if (src === before) break;
  }

  // Extract outermost `<svg ...>...</svg>` or self-closing `<svg .../>`.
  const openSvgMatch = /<(?:[a-zA-Z0-9_-]+:)?svg\b[^>]*>/i.exec(src);
  if (!openSvgMatch) {
    return { ok: false, error: 'Input does not contain a valid <svg> root element.' };
  }
  const startIdx = openSvgMatch.index;
  const closeSvgMatches = [...src.matchAll(/<\/(?:[a-zA-Z0-9_-]+:)?svg\s*>/gi)];
  const lastClose = closeSvgMatches[closeSvgMatches.length - 1];
  let slice: string;
  if (openSvgMatch[0].endsWith('/>')) {
    slice = openSvgMatch[0];
  } else if (lastClose && lastClose.index !== undefined && lastClose.index > startIdx) {
    slice = src.slice(startIdx, lastClose.index + lastClose[0].length);
  } else {
    return { ok: false, error: 'Malformed <svg> element: missing closing </svg> tag.' };
  }

  const observedColors = new Set<string>();
  let hasGradient = false;
  let rootSeen = false;
  let rootHasXmlns = false;
  let rootHasViewBox = false;
  let rootWidth: number | null = null;
  let rootHeight: number | null = null;
  let renderedElements = 0;

  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9_:-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  const out: string[] = [];
  let lastIndex = 0;

  for (const m of slice.matchAll(tagRe)) {
    const matchIndex = m.index ?? 0;
    // Discard text nodes outside `<title>`/`<desc>` — pure vector icons don't need arbitrary text,
    // and stripping text prevents any stray payload from surviving.
    lastIndex = matchIndex + m[0].length;

    const isClosing = m[1] === '/';
    const rawTag = m[2]!;
    const rawAttrs = m[3] ?? '';
    const isSelfClosing = m[4] === '/';

    // Strip optional namespace prefix (e.g. `svg:path` -> `path`).
    const colonIdx = rawTag.indexOf(':');
    const localTag = (colonIdx >= 0 ? rawTag.slice(colonIdx + 1) : rawTag).toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(localTag)) {
      continue;
    }

    if (isClosing) {
      out.push(`</${localTag}>`);
      continue;
    }

    if (localTag === 'lineargradient' || localTag === 'radialgradient') {
      hasGradient = true;
    }
    if (localTag !== 'svg' && localTag !== 'defs' && localTag !== 'title' && localTag !== 'desc') {
      renderedElements++;
    }

    const attrs: Array<{ name: string; value: string }> = [];
    const seenAttrNames = new Set<string>();
    for (const am of rawAttrs.matchAll(attrRe)) {
      const aName = am[1]!;
      const aVal = am[2] ?? am[3] ?? am[4] ?? '';
      const cleaned = sanitizeAttribute(aName, aVal, observedColors);
      if (!cleaned) continue;
      const keyLower = cleaned.name.toLowerCase();
      if (seenAttrNames.has(keyLower)) continue;
      seenAttrNames.add(keyLower);

      if (!rootSeen && localTag === 'svg') {
        if (keyLower === 'xmlns') rootHasXmlns = true;
        if (keyLower === 'viewbox') rootHasViewBox = true;
        if (keyLower === 'width') {
          const parsed = Number.parseFloat(cleaned.value);
          if (Number.isFinite(parsed) && parsed > 0) rootWidth = parsed;
        }
        if (keyLower === 'height') {
          const parsed = Number.parseFloat(cleaned.value);
          if (Number.isFinite(parsed) && parsed > 0) rootHeight = parsed;
        }
      }
      attrs.push(cleaned);
    }

    if (!rootSeen && localTag === 'svg') {
      rootSeen = true;
      if (!rootHasXmlns) {
        attrs.unshift({ name: 'xmlns', value: 'http://www.w3.org/2000/svg' });
      }
      if (!rootHasViewBox) {
        const w = rootWidth ?? 24;
        const h = rootHeight ?? 24;
        attrs.push({ name: 'viewBox', value: `0 0 ${w} ${h}` });
      }
    }

    const attrStr = attrs.map((a) => ` ${a.name}="${escapeXmlAttr(a.value)}"`).join('');
    out.push(`<${localTag}${attrStr}${isSelfClosing ? '/>' : '>'}`);
  }

  void lastIndex;
  if (!rootSeen || renderedElements === 0) {
    return { ok: false, error: 'SVG contains no safe vector shapes after sanitization.' };
  }

  const sanitized = out.join('');
  // Final safety assertion: never emit script tags, event handlers, or dangerous URI schemes.
  if (
    /<script\b/i.test(sanitized) ||
    /\bon[a-z]+\s*=/i.test(sanitized) ||
    /javascript\s*:/i.test(sanitized) ||
    /<foreignobject\b/i.test(sanitized)
  ) {
    return { ok: false, error: 'SVG failed post-sanitization safety check.' };
  }

  const isMulticolor = hasGradient || observedColors.size >= 2;
  return { ok: true, svg: sanitized, isMulticolor };
}

/**
 * Encodes a sanitized SVG string as a `data:image/svg+xml;base64,...` URL suitable
 * for CSS `mask-image` or `<img src="...">` under `img-src 'self' data:` CSP.
 */
export function svgToDataUrl(sanitizedSvg: string): string {
  // Works in both Node.js and browser environments without relying on Buffer globally.
  const bytes = new TextEncoder().encode(sanitizedSvg);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : '';
  return `data:image/svg+xml;base64,${b64}`;
}

// ---------------------------------------------------------------------------
// Byte-preserving YAML frontmatter splicer for `icon` and `iconColor`
// ---------------------------------------------------------------------------

const YAML_NEEDS_QUOTE_RE =
  /^[\s#:[\]{}*&!|>%@`'"-]|[\s]$|:\s|\s#|^(?:true|false|yes|no|on|off|null|~)$/i;

function formatYamlScalar(value: string): string {
  // Quote hex colors (leading `#`), emojis / non-ASCII, or YAML-special characters.
  if (
    YAML_NEEDS_QUOTE_RE.test(value) ||
    /[^\x20-\x7E]/.test(value) ||
    /[\r\n\t]/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * Splices `icon` and `iconColor` in a Markdown note's YAML frontmatter while
 * preserving every other frontmatter key, comment, indentation, line ending
 * (`\r\n` vs `\n`), UTF-8 BOM, and Markdown body byte-for-byte.
 */
export function spliceFrontmatterIcon(
  source: string,
  update: { icon: string | null; color?: string | null },
  fieldNames?: { icon?: string; color?: string },
): string {
  const iconKey = (fieldNames?.icon ?? DEFAULT_ICON_FRONTMATTER_FIELD).trim() || DEFAULT_ICON_FRONTMATTER_FIELD;
  const colorKey =
    (fieldNames?.color ?? DEFAULT_ICON_COLOR_FRONTMATTER_FIELD).trim() || DEFAULT_ICON_COLOR_FRONTMATTER_FIELD;

  const hasBom = source.startsWith('\uFEFF');
  const content = hasBom ? source.slice(1) : source;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  const nextIcon = update.icon && update.icon.trim().length > 0 ? update.icon.trim() : null;
  const nextColor = nextIcon && update.color ? normalizeIconColor(update.color) : null;

  // Match leading frontmatter block starting on line 1.
  const fmRe = /^(---[ \t]*)(\r?\n)([\s\S]*?)(\r?\n)((?:---|\.\.\.)[ \t]*)(\r?\n|$)/;
  const emptyFmRe = /^(---[ \t]*)(\r?\n)((?:---|\.\.\.)[ \t]*)(\r?\n|$)/;

  const fmMatch = fmRe.exec(content);
  const emptyMatch = !fmMatch ? emptyFmRe.exec(content) : null;

  if (!fmMatch && !emptyMatch) {
    // No existing frontmatter.
    if (!nextIcon) {
      return source;
    }
    const fmLines = [`---`, `${iconKey}: ${formatYamlScalar(nextIcon)}`];
    if (nextColor) {
      fmLines.push(`${colorKey}: ${formatYamlScalar(nextColor)}`);
    }
    fmLines.push('---');
    const prefix = `${fmLines.join(eol)}${eol}`;
    return `${hasBom ? '\uFEFF' : ''}${prefix}${content}`;
  }

  const openFence = fmMatch ? fmMatch[1]! : emptyMatch![1]!;
  const openEol = fmMatch ? fmMatch[2]! : emptyMatch![2]!;
  const innerRaw = fmMatch ? fmMatch[3]! : '';
  const closeEol = fmMatch ? fmMatch[4]! : openEol;
  const closeFence = fmMatch ? fmMatch[5]! : emptyMatch![3]!;
  const trailingEol = fmMatch ? fmMatch[6]! : emptyMatch![4]!;
  const body = content.slice((fmMatch ?? emptyMatch)![0].length);

  const lines = innerRaw.length > 0 ? innerRaw.split(/\r?\n/) : [];
  const lineEol = openEol || eol;

  const iconKeyLower = iconKey.toLowerCase();
  const colorKeyLower = colorKey.toLowerCase();

  let iconLineIdx = -1;
  let colorLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Only match top-level (column-0) YAML keys.
    const km = /^([A-Za-z0-9_.-]+)[ \t]*:/.exec(line);
    if (!km) continue;
    const foundLower = km[1]!.toLowerCase();
    if (foundLower === iconKeyLower && iconLineIdx === -1) {
      iconLineIdx = i;
    } else if (foundLower === colorKeyLower && colorLineIdx === -1) {
      colorLineIdx = i;
    }
  }

  const nextLines = [...lines];

  if (nextIcon === null) {
    // Remove icon and iconColor lines (highest index first so indices stay valid).
    const toRemove = [iconLineIdx, colorLineIdx].filter((idx) => idx >= 0).sort((a, b) => b - a);
    if (toRemove.length === 0) {
      return source;
    }
    for (const idx of toRemove) {
      nextLines.splice(idx, 1);
    }
    // If frontmatter is now completely empty (no remaining non-blank lines), drop the empty block.
    const hasRemainingContent = nextLines.some((l) => l.trim().length > 0);
    if (!hasRemainingContent) {
      return `${hasBom ? '\uFEFF' : ''}${body}`;
    }
    return `${hasBom ? '\uFEFF' : ''}${openFence}${openEol}${nextLines.join(lineEol)}${closeEol}${closeFence}${trailingEol}${body}`;
  }

  // Setting icon (and optional iconColor).
  const formattedIconLine = `${iconKey}: ${formatYamlScalar(nextIcon)}`;
  if (iconLineIdx >= 0) {
    nextLines[iconLineIdx] = formattedIconLine;
  } else {
    nextLines.push(formattedIconLine);
    iconLineIdx = nextLines.length - 1;
  }

  if (nextColor) {
    const formattedColorLine = `${colorKey}: ${formatYamlScalar(nextColor)}`;
    if (colorLineIdx >= 0) {
      nextLines[colorLineIdx] = formattedColorLine;
    } else {
      // Insert iconColor directly after icon line for readability.
      nextLines.splice(iconLineIdx + 1, 0, formattedColorLine);
    }
  } else if (colorLineIdx >= 0) {
    nextLines.splice(colorLineIdx, 1);
  }

  const nextInner = nextLines.join(lineEol);
  const effectiveCloseEol = fmMatch ? closeEol : lineEol;
  const result = `${hasBom ? '\uFEFF' : ''}${openFence}${openEol}${nextInner}${effectiveCloseEol}${closeFence}${trailingEol}${body}`;
  return result;
}
