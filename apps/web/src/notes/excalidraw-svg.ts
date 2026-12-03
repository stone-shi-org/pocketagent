import DOMPurify from 'dompurify';
import type {
  ExcalidrawElementRecord,
  ExcalidrawScene,
  ParsedExcalidrawSuccess,
} from '@pocketagent/protocol';

/**
 * PA-209 (Notes v2 7): Safe static SVG rendering & sanitization for Excalidraw
 * embeds (`![[x.excalidraw]]`, `![[x.excalidraw.md]]`, `![alt](x.excalidraw)`).
 *
 * Security posture:
 * - Every generated SVG — whether produced by our lightweight geometric
 *   fallback renderer or lazily by `@excalidraw/excalidraw`'s `exportToSvg` —
 *   is treated as untrusted input and strictly sanitized before use.
 * - Previews are ALWAYS encoded as `data:image/svg+xml;charset=utf-8,...` and
 *   displayed via `<img src="..." />`, never injected as raw inline SVG DOM
 *   markup. This provides defense-in-depth (no script execution, no event
 *   handlers, no external network fetches) while staying 100% compatible with
 *   `APP_CSP` (`img-src 'self' data:`).
 */

const MAX_SVG_BYTES = 2 * 1024 * 1024;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (trimmed === 'transparent' || trimmed === 'none') return trimmed;
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^(?:rgb|rgba|hsl|hsla)\(\s*[\d.%\s,/+-]+\)$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z]{3,24}$/.test(trimmed)) return trimmed;
  return fallback;
}

function safeNum(raw: unknown, fallback = 0): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

/**
 * Strips any dangerous tags, event handlers, or external/scripted URIs from an
 * SVG document. Runs both DOMPurify (when a DOM is available) and a strict
 * structural pass so unit tests in Node and browsers share the same guarantees.
 */
export function sanitizeExcalidrawSvg(rawSvg: string): string {
  if (!rawSvg || rawSvg.length > MAX_SVG_BYTES) return '';

  let cleaned = rawSvg;

  if (typeof window !== 'undefined' && DOMPurify.isSupported) {
    cleaned = DOMPurify.sanitize(cleaned, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: [
        'script',
        'foreignObject',
        'iframe',
        'object',
        'embed',
        'animate',
        'animateMotion',
        'animateTransform',
        'set',
        'handler',
        'meta',
        'a',
      ],
      FORBID_ATTR: [
        'onload',
        'onerror',
        'onclick',
        'onmouseover',
        'onmousedown',
        'onmouseup',
        'onfocus',
        'onblur',
        'onbegin',
        'onend',
        'onrepeat',
      ],
    });
  }

  // Structural defense-in-depth pass (active in Node tests and browsers alike):
  // 1. Remove dangerous block and self-closing tags outright.
  const forbiddenBlockTags =
    /<\s*(script|foreignobject|iframe|object|embed|handler|animate|animatemotion|animatetransform|set)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
  const forbiddenSelfClosingTags =
    /<\s*(script|foreignobject|iframe|object|embed|handler|animate|animatemotion|animatetransform|set|meta)\b[^>]*\/?\s*>/gi;
  cleaned = cleaned.replace(forbiddenBlockTags, '').replace(forbiddenSelfClosingTags, '');

  // 2. Strip any inline `on*` event handler attributes.
  cleaned = cleaned.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // 3. Sanitize `href` / `xlink:href` / `src` attributes: permit ONLY `#local-id`
  //    or raster `data:image/(png|jpeg|jpg|gif|webp|avif|bmp);base64,...` URIs.
  //    Reject `javascript:`, `http(s):`, `//`, `data:image/svg+xml`, `data:text/html`.
  cleaned = cleaned.replace(
    /\s+((?:xlink:)?href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (_full, attrName: string, dqVal?: string, sqVal?: string) => {
      const val = (dqVal ?? sqVal ?? '').trim();
      if (
        /^#[A-Za-z0-9_-]+$/.test(val) ||
        /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(val)
      ) {
        return ` ${attrName}="${escapeXml(val)}"`;
      }
      return '';
    },
  );

  // 4. Neutralize external/scripted CSS `url(...)` references inside `<style>` or `style=""`,
  //    allowing only local fragment `url(#...)` references (e.g. masks/clipPaths/markers).
  cleaned = cleaned.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (_m, _q: string, target: string) => {
    const trimmed = target.trim();
    if (/^#[A-Za-z0-9_-]+$/.test(trimmed)) {
      return `url(${trimmed})`;
    }
    return 'none';
  });

  // 5. Strip `@import` rules inside `<style>` blocks (prevents external font/CSS fetches).
  cleaned = cleaned.replace(/@import\b[^;]*;?/gi, '');

  // 6. Strip `@font-face` external `http(s):` or protocol-relative font URLs.
  cleaned = cleaned.replace(/src\s*:\s*[^;}]*(?:https?:|\/\/)[^;}]*;?/gi, '');

  cleaned = cleaned.trim();
  const svgStart = cleaned.search(/<svg\b/i);
  const svgEnd = cleaned.toLowerCase().lastIndexOf('</svg>');
  if (svgStart === -1 || svgEnd === -1 || svgEnd <= svgStart) {
    return '';
  }

  let rootSvg = cleaned.slice(svgStart, svgEnd + 6);
  if (!/\bxmlns\s*=/i.test(rootSvg.slice(0, rootSvg.indexOf('>') + 1))) {
    rootSvg = rootSvg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  return rootSvg;
}

/**
 * Wraps an already-sanitized SVG string in a CSP-safe `data:image/svg+xml` URL
 * suitable for `<img src="..." />`.
 */
export function svgToSafeDataUrl(sanitizedSvg: string): string {
  if (!sanitizedSvg) return '';
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizedSvg)}`;
}

// ---- Pure Synchronous Static SVG Fallback Renderer --------------------------

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function getElementPoints(el: ExcalidrawElementRecord): Array<[number, number]> | null {
  if (!Array.isArray(el.points)) return null;
  const pts: Array<[number, number]> = [];
  for (const pt of el.points) {
    if (Array.isArray(pt) && pt.length >= 2) {
      pts.push([safeNum(pt[0]), safeNum(pt[1])]);
    }
  }
  return pts.length > 0 ? pts : null;
}

function computeSceneBounds(elements: readonly ExcalidrawElementRecord[]): Bounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const el of elements) {
    if (el.isDeleted) continue;
    const x = safeNum(el.x);
    const y = safeNum(el.y);
    const w = safeNum(el.width);
    const h = safeNum(el.height);
    const pts = getElementPoints(el);
    if (pts) {
      for (const [px, py] of pts) {
        include(x + px, y + py);
      }
    } else {
      include(x, y);
      include(x + w, y + h);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { minX, minY, maxX, maxY };
}

function strokeDashArrayAttr(strokeStyle: unknown, strokeWidth: number): string {
  if (strokeStyle === 'dashed') {
    const dash = Math.max(4, strokeWidth * 4);
    const gap = Math.max(3, strokeWidth * 3);
    return ` stroke-dasharray="${dash} ${gap}"`;
  }
  if (strokeStyle === 'dotted') {
    const dot = Math.max(1.5, strokeWidth);
    const gap = Math.max(3, strokeWidth * 2.5);
    return ` stroke-dasharray="${dot} ${gap}"`;
  }
  return '';
}

function rotationTransformAttr(el: ExcalidrawElementRecord): string {
  const angle = safeNum(el.angle);
  if (Math.abs(angle) < 1e-4) return '';
  const deg = (angle * 180) / Math.PI;
  const cx = safeNum(el.x) + safeNum(el.width) / 2;
  const cy = safeNum(el.y) + safeNum(el.height) / 2;
  return ` transform="rotate(${deg.toFixed(2)} ${cx.toFixed(2)} ${cy.toFixed(2)})"`;
}

function renderArrowheadSvg(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  strokeColor: string,
  strokeWidth: number,
): string {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 1e-3) return '';
  const ux = dx / len;
  const uy = dy / len;
  const headLen = Math.max(10, strokeWidth * 4.5);
  const spread = 0.45;
  const cos = Math.cos(spread);
  const sin = Math.sin(spread);
  const p1x = toX - headLen * (ux * cos - uy * sin);
  const p1y = toY - headLen * (ux * sin + uy * cos);
  const p2x = toX - headLen * (ux * cos + uy * sin);
  const p2y = toY - headLen * (-ux * sin + uy * cos);
  return `<path d="M ${p1x.toFixed(1)} ${p1y.toFixed(1)} L ${toX.toFixed(1)} ${toY.toFixed(1)} L ${p2x.toFixed(1)} ${p2y.toFixed(1)}" fill="none" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`;
}

function renderElementSvg(el: ExcalidrawElementRecord): string {
  if (el.isDeleted) return '';
  const x = safeNum(el.x);
  const y = safeNum(el.y);
  const w = Math.max(0, safeNum(el.width));
  const h = Math.max(0, safeNum(el.height));
  const stroke = safeColor(el.strokeColor, '#1e1e1e');
  const rawBg = safeColor(el.backgroundColor, 'transparent');
  const fill = rawBg === 'transparent' ? 'none' : rawBg;
  const strokeWidth = Math.max(0.5, safeNum(el.strokeWidth, 2));
  const opacity = Math.max(0, Math.min(1, safeNum(el.opacity, 100) / 100));
  const opacityAttr = opacity < 0.999 ? ` opacity="${opacity.toFixed(2)}"` : '';
  const dashAttr = strokeDashArrayAttr(el.strokeStyle, strokeWidth);
  const rotAttr = rotationTransformAttr(el);

  switch (el.type) {
    case 'rectangle':
    case 'frame':
    case 'magicframe':
    case 'embeddable':
    case 'iframe': {
      const rx = el.roundness ? Math.min(w, h) * 0.12 : 0;
      const rxAttr = rx > 0.5 ? ` rx="${rx.toFixed(1)}" ry="${rx.toFixed(1)}"` : '';
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"${rxAttr} fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}${opacityAttr}${rotAttr} />`;
    }
    case 'ellipse': {
      const cx = x + w / 2;
      const cy = y + h / 2;
      return `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${(w / 2).toFixed(1)}" ry="${(h / 2).toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}${opacityAttr}${rotAttr} />`;
    }
    case 'diamond': {
      const pts = [
        `${(x + w / 2).toFixed(1)},${y.toFixed(1)}`,
        `${(x + w).toFixed(1)},${(y + h / 2).toFixed(1)}`,
        `${(x + w / 2).toFixed(1)},${(y + h).toFixed(1)}`,
        `${x.toFixed(1)},${(y + h / 2).toFixed(1)}`,
      ].join(' ');
      return `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round"${dashAttr}${opacityAttr}${rotAttr} />`;
    }
    case 'line':
    case 'arrow': {
      const pts = getElementPoints(el);
      if (!pts || pts.length < 2) return '';
      const absPts = pts.map(([px, py]) => [x + px, y + py] as const);
      const d = absPts
        .map(([px, py], i) => `${i === 0 ? 'M' : 'L'} ${px.toFixed(1)} ${py.toFixed(1)}`)
        .join(' ');
      const lineFill = el.type === 'line' && el.polygon === true ? fill : 'none';
      let out = `<g${opacityAttr}${rotAttr}><path d="${d}" fill="${lineFill}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dashAttr} />`;
      if (el.type === 'arrow' && el.endArrowhead !== null) {
        const prev = absPts[absPts.length - 2]!;
        const last = absPts[absPts.length - 1]!;
        out += renderArrowheadSvg(prev[0], prev[1], last[0], last[1], stroke, strokeWidth);
      }
      if (el.type === 'arrow' && el.startArrowhead) {
        const first = absPts[0]!;
        const next = absPts[1]!;
        out += renderArrowheadSvg(next[0], next[1], first[0], first[1], stroke, strokeWidth);
      }
      out += '</g>';
      return out;
    }
    case 'freedraw': {
      const pts = getElementPoints(el);
      if (!pts || pts.length === 0) return '';
      if (pts.length === 1) {
        const [px, py] = pts[0]!;
        return `<circle cx="${(x + px).toFixed(1)}" cy="${(y + py).toFixed(1)}" r="${Math.max(1, strokeWidth / 2).toFixed(1)}" fill="${stroke}"${opacityAttr} />`;
      }
      const d = pts
        .map(([px, py], i) => `${i === 0 ? 'M' : 'L'} ${(x + px).toFixed(1)} ${(y + py).toFixed(1)}`)
        .join(' ');
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${opacityAttr}${rotAttr} />`;
    }
    case 'text': {
      const rawText = typeof el.text === 'string' ? el.text : '';
      if (!rawText) return '';
      const fontSize = Math.max(8, Math.min(200, safeNum(el.fontSize, 20)));
      const lineHeight = safeNum(el.lineHeight, 1.25);
      const fontFamily =
        el.fontFamily === 3
          ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
          : 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
      const align = el.textAlign === 'center' ? 'middle' : el.textAlign === 'right' ? 'end' : 'start';
      const anchorX =
        align === 'middle' ? x + w / 2 : align === 'end' ? x + w : x;
      const lines = rawText.split(/\r?\n/);
      const tspans = lines
        .map((line, i) => {
          const ly = y + fontSize + i * fontSize * lineHeight;
          return `<tspan x="${anchorX.toFixed(1)}" y="${ly.toFixed(1)}">${escapeXml(line || ' ')}</tspan>`;
        })
        .join('');
      return `<text fill="${stroke}" font-size="${fontSize.toFixed(1)}" font-family="${fontFamily}" text-anchor="${align}"${opacityAttr}${rotAttr}>${tspans}</text>`;
    }
    case 'image': {
      // Static placeholder for embedded vault images (replaced when lazy rich export hydrates).
      return `<g${opacityAttr}${rotAttr}><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="6" fill="#f1f3f5" stroke="#ced4da" stroke-width="1.5" /><text x="${(x + w / 2).toFixed(1)}" y="${(y + h / 2 + 4).toFixed(1)}" fill="#868e96" font-size="13" font-family="system-ui, sans-serif" text-anchor="middle">Image</text></g>`;
    }
    default:
      return '';
  }
}

/**
 * Generates a self-contained, sanitized static SVG preview synchronously for
 * any parsed `ExcalidrawScene`. Never throws.
 */
export function renderExcalidrawStaticSvg(scene: ExcalidrawScene): string {
  const active = scene.elements.filter((el) => !el.isDeleted);
  const bg = safeColor(scene.appState.viewBackgroundColor, '#ffffff');
  const isDark = scene.appState.theme === 'dark';
  const fillBg = bg === 'transparent' ? (isDark ? '#121212' : '#ffffff') : bg;

  if (active.length === 0) {
    const emptySvg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120" width="360" height="120">`,
      `<rect x="0" y="0" width="360" height="120" rx="8" fill="${fillBg}" stroke="#d0d7de" stroke-width="1" />`,
      `<text x="180" y="65" fill="#6e7781" font-size="14" font-family="system-ui, sans-serif" text-anchor="middle">Empty Excalidraw drawing</text>`,
      `</svg>`,
    ].join('');
    return sanitizeExcalidrawSvg(emptySvg);
  }

  const bounds = computeSceneBounds(active);
  if (!bounds) return '';

  const pad = 20;
  const vx = bounds.minX - pad;
  const vy = bounds.minY - pad;
  const vw = Math.max(80, bounds.maxX - bounds.minX + pad * 2);
  const vh = Math.max(60, bounds.maxY - bounds.minY + pad * 2);
  const body = active.map(renderElementSvg).join('');

  const rawSvg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}" width="${Math.min(1600, Math.ceil(vw))}" height="${Math.min(1200, Math.ceil(vh))}">`,
    `<rect x="${vx.toFixed(1)}" y="${vy.toFixed(1)}" width="${vw.toFixed(1)}" height="${vh.toFixed(1)}" fill="${fillBg}" />`,
    body,
    `</svg>`,
  ].join('');

  return sanitizeExcalidrawSvg(rawSvg);
}

/**
 * Generates a CSP-safe `data:image/svg+xml;charset=utf-8,...` URL synchronously.
 */
export function renderExcalidrawStaticSvgDataUrl(scene: ExcalidrawScene): string {
  return svgToSafeDataUrl(renderExcalidrawStaticSvg(scene));
}

// ---- Lazy High-Fidelity `@excalidraw/excalidraw` SVG Renderer ---------------

export interface RichExcalidrawSvgOptions {
  resolveImageDataUrl?: (
    wikilinkTarget: string,
  ) => Promise<{ dataURL: string; mimeType: string } | null>;
}

/**
 * Lazily loads `@excalidraw/excalidraw`'s `exportToSvg` in the browser to render
 * hand-drawn roughjs strokes and embedded vault images, then strictly sanitizes
 * the resulting SVG and returns a `data:image/svg+xml` URL for `<img>`.
 *
 * Falls back transparently to `renderExcalidrawStaticSvgDataUrl` if `exportToSvg`
 * is unavailable (e.g. headless/Node environments).
 */
export async function renderExcalidrawRichSvgDataUrl(
  parsed: ParsedExcalidrawSuccess,
  opts: RichExcalidrawSvgOptions = {},
): Promise<string> {
  const fallback = renderExcalidrawStaticSvgDataUrl(parsed.scene);
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return fallback;
  }

  try {
    const win = window as Window & { EXCALIDRAW_ASSET_PATH?: string };
    if (!win.EXCALIDRAW_ASSET_PATH) {
      win.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
    }

    const { exportToSvg } = await import('@excalidraw/excalidraw');
    const files: Record<string, unknown> =
      parsed.format === 'json' ? { ...parsed.scene.files } : {};

    if (parsed.format === 'markdown' && opts.resolveImageDataUrl) {
      for (const entry of parsed.embeddedFiles) {
        if (entry.kind !== 'wikilink') continue;
        const resolved = await opts.resolveImageDataUrl(entry.target).catch(() => null);
        if (resolved) {
          files[entry.fileId] = {
            id: entry.fileId,
            dataURL: resolved.dataURL,
            mimeType: resolved.mimeType,
            created: Date.now(),
          };
        }
      }
    }

    const svgEl = await exportToSvg({
      elements: parsed.scene.elements.filter((el) => !el.isDeleted) as never,
      appState: {
        ...parsed.scene.appState,
        exportBackground: true,
        exportWithDarkMode: parsed.scene.appState.theme === 'dark',
      } as never,
      files: files as never,
    });

    const sanitized = sanitizeExcalidrawSvg(svgEl.outerHTML);
    return sanitized ? svgToSafeDataUrl(sanitized) : fallback;
  } catch {
    return fallback;
  }
}

/** Strips `.excalidraw.md`, `.excalidraw`, or `.md` for clean embed captions. */
export function stripExcalidrawExtension(fileName: string): string {
  return fileName.replace(/(\.excalidraw\.md|\.excalidraw|\.md)$/i, '');
}
