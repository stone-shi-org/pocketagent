import DOMPurify from 'dompurify';
import {
  computeCanvasBounds,
  computeCanvasEdgeGeometry,
  isSafeCanvasUrl,
  resolveCanvasColor,
  type CanvasDocument,
  type CanvasNode,
} from '@pocketagent/protocol';
import { baseNameOf, isImagePath, stripMarkdownExtension } from './wikilink-resolver.js';

/**
 * PA-210 (Notes v2 8): Safe static SVG rendering & sanitization for JSON Canvas
 * embeds (`![[x.canvas]]`, `![alt](x.canvas)`) and static preview thumbnails.
 *
 * Security posture (matching PA-209's Excalidraw SVG pipeline):
 * - All node text, filenames, URLs, labels, and colors are untrusted vault input.
 * - Colors are validated via `resolveCanvasColor` (`1`–`6` presets or `#hex` only).
 * - Generated SVGs pass through DOMPurify + a structural sanitizer stripping
 *   `<script>`, `<foreignObject>`, `on*` handlers, and external URIs.
 * - Previews are rendered via `<img src="data:image/svg+xml;charset=utf-8,..." />`
 *   so untrusted markup never enters the DOM and `APP_CSP` (`img-src 'self' data:`)
 *   is strictly respected.
 */

const MAX_SVG_BYTES = 2 * 1024 * 1024;
const DEFAULT_BORDER = '#d3d3d9';
const DEFAULT_EDGE_STROKE = '#86868b';
const DEFAULT_CARD_BG = '#ffffff';
const DEFAULT_GROUP_BG = '#f4f4f6';
const DEFAULT_TEXT = '#0b0b0d';
const DEFAULT_MUTED = '#64646c';

function escapeXml(value: unknown): string {
  const str = typeof value === 'string' ? value : value == null ? '' : String(value);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripMarkdownForSvg(md: string): string[] {
  const cleaned = md
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/!\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/g, '[$1]')
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/[*_~`]/g, '');
  return cleaned.split(/\r?\n/);
}

function wrapLines(rawLines: readonly string[], maxCharsPerLine: number, maxLines: number): string[] {
  const out: string[] = [];
  const cap = Math.max(8, maxCharsPerLine);
  for (const raw of rawLines) {
    if (out.length >= maxLines) break;
    const trimmed = raw.trimEnd();
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    let remaining = trimmed;
    while (remaining.length > 0 && out.length < maxLines) {
      if (remaining.length <= cap) {
        out.push(remaining);
        break;
      }
      let cut = remaining.lastIndexOf(' ', cap);
      if (cut < Math.floor(cap * 0.45)) cut = cap;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
  }
  if (out.length === maxLines && rawLines.length > maxLines) {
    const last = out[maxLines - 1] ?? '';
    out[maxLines - 1] = last.length > 3 ? `${last.slice(0, Math.max(1, cap - 1))}…` : `${last}…`;
  }
  return out;
}

function formatLinkHost(url: string): string {
  if (!isSafeCanvasUrl(url)) return 'Invalid URL';
  try {
    const parsed = new URL(url);
    return parsed.hostname + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '');
  } catch {
    return url;
  }
}

/**
 * Strips any dangerous tags, event handlers, or external/scripted URIs from an
 * SVG document. Active in both browsers (DOMPurify + regex pass) and Node tests.
 */
export function sanitizeCanvasSvg(rawSvg: string): string {
  if (!rawSvg || rawSvg.length > MAX_SVG_BYTES) return '';

  let cleaned = rawSvg;
  if (typeof window !== 'undefined' && DOMPurify.isSupported) {
    cleaned = DOMPurify.sanitize(cleaned, {
      USE_PROFILES: { svg: true },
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
      FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
    });
  }

  const forbiddenBlockTags =
    /<\s*(script|foreignobject|iframe|object|embed|handler|animate|animatemotion|animatetransform|set)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
  const forbiddenSelfClosingTags =
    /<\s*(script|foreignobject|iframe|object|embed|handler|animate|animatemotion|animatetransform|set|meta)\b[^>]*\/?\s*>/gi;
  cleaned = cleaned.replace(forbiddenBlockTags, '').replace(forbiddenSelfClosingTags, '');
  cleaned = cleaned.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  cleaned = cleaned.replace(
    /\s+((?:xlink:)?href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (_full, attrName: string, dqVal?: string, sqVal?: string) => {
      const val = (dqVal ?? sqVal ?? '').trim();
      if (/^#[A-Za-z0-9_-]+$/.test(val)) {
        return ` ${attrName}="${escapeXml(val)}"`;
      }
      return '';
    },
  );
  cleaned = cleaned.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
    (_full, dq?: string, sq?: string, bare?: string) => {
      const target = (dq ?? sq ?? bare ?? '').trim();
      if (/^#[A-Za-z0-9_-]+$/.test(target)) {
        return `url(${target})`;
      }
      return 'none';
    },
  );
  return cleaned;
}

function renderNodeSvg(node: CanvasNode, index: number, defs: string[]): string {
  const color = resolveCanvasColor(node.color);
  const clipId = `pa-cv-clip-${index}`;
  const x = Math.round(node.x);
  const y = Math.round(node.y);
  const w = Math.max(20, Math.round(node.width));
  const h = Math.max(20, Math.round(node.height));

  if (node.type === 'group') {
    const stroke = color ? color.stroke : DEFAULT_BORDER;
    const fill = color ? color.groupFill : DEFAULT_GROUP_BG;
    const label = typeof node.label === 'string' ? node.label.trim() : '';
    const parts: string[] = [];
    parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="1.5" />`,
    );
    if (label) {
      const labelDisplay = label.length > 42 ? `${label.slice(0, 41)}…` : label;
      const pillW = Math.min(w, Math.max(64, labelDisplay.length * 7.8 + 18));
      parts.push(
        `<rect x="${x}" y="${y - 26}" width="${Math.round(pillW)}" height="22" rx="6" ry="6" fill="${escapeXml(color ? color.stroke : '#e6e6eb')}" />`,
      );
      parts.push(
        `<text x="${x + 9}" y="${y - 11}" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="${color ? '#ffffff' : DEFAULT_TEXT}">${escapeXml(labelDisplay)}</text>`,
      );
    }
    return parts.join('');
  }

  defs.push(`<clipPath id="${clipId}"><rect x="${x + 2}" y="${y + 2}" width="${Math.max(4, w - 4)}" height="${Math.max(4, h - 4)}" rx="8" ry="8" /></clipPath>`);

  const stroke = color ? color.stroke : DEFAULT_BORDER;
  const fill = color ? color.fill : DEFAULT_CARD_BG;
  const parts: string[] = [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10" fill="${DEFAULT_CARD_BG}" stroke="${escapeXml(stroke)}" stroke-width="1.6" />`,
  ];
  if (color) {
    parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10" fill="${escapeXml(fill)}" stroke="none" />`,
    );
  }

  const innerParts: string[] = [];

  if (node.type === 'text') {
    const rawText = typeof node.text === 'string' ? node.text : '';
    const maxChars = Math.max(10, Math.floor((w - 24) / 7.4));
    const maxLines = Math.max(1, Math.floor((h - 22) / 18));
    const lines = wrapLines(stripMarkdownForSvg(rawText), maxChars, maxLines);
    lines.forEach((line, idx) => {
      if (!line) return;
      const ly = y + 24 + idx * 18;
      innerParts.push(
        `<text x="${x + 12}" y="${ly}" font-family="system-ui, -apple-system, sans-serif" font-size="13" fill="${DEFAULT_TEXT}">${escapeXml(line)}</text>`,
      );
    });
  } else if (node.type === 'file') {
    const filePath = typeof node.file === 'string' ? node.file : '';
    const subpath = typeof node.subpath === 'string' ? node.subpath : '';
    const isImg = isImagePath(filePath);
    const title = isImg ? baseNameOf(filePath) : stripMarkdownExtension(baseNameOf(filePath)) || filePath;
    const badge = isImg ? 'IMAGE' : 'FILE';
    innerParts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="32" fill="${escapeXml(color ? color.fill : '#f4f4f6')}" />`,
      `<line x1="${x}" y1="${y + 32}" x2="${x + w}" y2="${y + 32}" stroke="${escapeXml(DEFAULT_BORDER)}" stroke-width="1" />`,
      `<text x="${x + 12}" y="${y + 20}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" font-weight="600" fill="${DEFAULT_TEXT}">${escapeXml(title.slice(0, 44))}</text>`,
      `<text x="${x + 12}" y="${y + 52}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="${DEFAULT_MUTED}">${escapeXml(badge)} · ${escapeXml(filePath.slice(0, 48))}${subpath ? ` ${escapeXml(subpath.slice(0, 24))}` : ''}</text>`,
    );
  } else if (node.type === 'link') {
    const url = typeof node.url === 'string' ? node.url : '';
    const safe = isSafeCanvasUrl(url);
    const host = formatLinkHost(url);
    innerParts.push(
      `<text x="${x + 12}" y="${y + 24}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="600" fill="${safe ? '#0a66ff' : '#e02d23'}">${safe ? 'LINK' : 'UNSAFE LINK'}</text>`,
      `<text x="${x + 12}" y="${y + 44}" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600" fill="${DEFAULT_TEXT}">${escapeXml(host.slice(0, 40))}</text>`,
      `<text x="${x + 12}" y="${y + 64}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="${DEFAULT_MUTED}">${escapeXml(url.slice(0, 48))}</text>`,
    );
  } else {
    innerParts.push(
      `<text x="${x + 12}" y="${y + 24}" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="${DEFAULT_MUTED}">${escapeXml(node.type)}</text>`,
    );
  }

  parts.push(`<g clip-path="url(#${clipId})">${innerParts.join('')}</g>`);
  return parts.join('');
}

/**
 * Generates a sanitized standalone SVG preview string for a `CanvasDocument`.
 */
export function renderCanvasStaticSvg(doc: CanvasDocument): string {
  const bounds = computeCanvasBounds(doc);
  if (!bounds) return '';

  const pad = 32;
  const vbX = Math.floor(bounds.minX - pad);
  const vbY = Math.floor(bounds.minY - pad);
  const vbW = Math.max(120, Math.ceil(bounds.width + pad * 2));
  const vbH = Math.max(80, Math.ceil(bounds.height + pad * 2));

  // Scale intrinsic pixel dimensions cleanly for crisp preview cards
  const maxDim = 960;
  const ratio = Math.min(1, maxDim / Math.max(vbW, vbH));
  const outW = Math.max(160, Math.round(vbW * ratio));
  const outH = Math.max(100, Math.round(vbH * ratio));

  const nodeById = new Map<string, CanvasNode>();
  for (const n of doc.nodes) nodeById.set(n.id, n);

  const defs: string[] = [];
  const groupParts: string[] = [];
  const cardParts: string[] = [];
  doc.nodes.forEach((node, idx) => {
    const rendered = renderNodeSvg(node, idx, defs);
    if (node.type === 'group') groupParts.push(rendered);
    else cardParts.push(rendered);
  });

  const edgeParts: string[] = [];
  for (const edge of doc.edges) {
    const fromNode = nodeById.get(edge.fromNode);
    const toNode = nodeById.get(edge.toNode);
    if (!fromNode || !toNode) continue;
    const geom = computeCanvasEdgeGeometry(fromNode, toNode, edge);
    const edgeColor = resolveCanvasColor(edge.color)?.stroke ?? DEFAULT_EDGE_STROKE;
    edgeParts.push(
      `<path d="${geom.pathD}" fill="none" stroke="${escapeXml(edgeColor)}" stroke-width="2" stroke-linecap="round" />`,
    );
    if (geom.toArrowPath) {
      edgeParts.push(`<path d="${geom.toArrowPath}" fill="${escapeXml(edgeColor)}" />`);
    }
    if (geom.fromArrowPath) {
      edgeParts.push(`<path d="${geom.fromArrowPath}" fill="${escapeXml(edgeColor)}" />`);
    }
    if (typeof edge.label === 'string' && edge.label.trim()) {
      const label = edge.label.trim().slice(0, 32);
      const pillW = Math.max(34, label.length * 7 + 16);
      const lx = Math.round(geom.labelPoint.x - pillW / 2);
      const ly = Math.round(geom.labelPoint.y - 11);
      edgeParts.push(
        `<rect x="${lx}" y="${ly}" width="${Math.round(pillW)}" height="22" rx="11" ry="11" fill="#ffffff" stroke="${escapeXml(edgeColor)}" stroke-width="1.2" />`,
        `<text x="${Math.round(geom.labelPoint.x)}" y="${Math.round(geom.labelPoint.y + 4)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11.5" fill="${DEFAULT_TEXT}">${escapeXml(label)}</text>`,
      );
    }
  }

  const rawSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="${vbX} ${vbY} ${vbW} ${vbH}">` +
    `<defs>${defs.join('')}</defs>` +
    `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="#fafafa" />` +
    `<g class="canvas-groups">${groupParts.join('')}</g>` +
    `<g class="canvas-edges">${edgeParts.join('')}</g>` +
    `<g class="canvas-nodes">${cardParts.join('')}</g>` +
    `</svg>`;

  return sanitizeCanvasSvg(rawSvg);
}

/**
 * Encodes a sanitized static SVG preview as a `data:image/svg+xml;charset=utf-8,...`
 * URL safe for `<img src="..." />` under `APP_CSP`.
 */
export function renderCanvasStaticSvgDataUrl(doc: CanvasDocument): string | null {
  const svg = renderCanvasStaticSvg(doc);
  if (!svg) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
