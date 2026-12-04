/**
 * PA-210 (Notes v2 8): JSON Canvas 1.0 (`.canvas`) parser, serializer,
 * geometry helpers, and immutable editing primitives.
 *
 * Open specification: https://jsoncanvas.org/spec/1.0/
 * Borrowed format — intentionally carries NO PocketAgent format-version stamp.
 *
 * Key invariants:
 * - Unknown keys on the root object, any node, or any edge are preserved verbatim
 *   across parse -> edit -> serialize cycles.
 * - Original file formatting (Obsidian compact tab-indented format, multi-line
 *   tab/space pretty JSON, or minified JSON), key order, line endings, and
 *   trailing newline are detected and preserved.
 * - No-op saves return `parsed.rawContent` verbatim (strictly byte-identical).
 * - Size caps (bytes, nodes, edges) guard against pathological or oversized files
 *   so corrupt/oversized files fall back cleanly to raw text.
 */

export const CANVAS_EXTENSIONS = ['.canvas'] as const;

export const MAX_CANVAS_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_CANVAS_NODES = 2_000;
export const MAX_CANVAS_EDGES = 5_000;

export const MIN_CANVAS_NODE_WIDTH = 60;
export const MIN_CANVAS_NODE_HEIGHT = 40;

export const CANVAS_SIDES = ['top', 'right', 'bottom', 'left'] as const;
export type CanvasSide = (typeof CANVAS_SIDES)[number];

export const CANVAS_ENDS = ['none', 'arrow'] as const;
export type CanvasEnd = (typeof CANVAS_ENDS)[number];

export const CANVAS_BACKGROUND_STYLES = ['cover', 'ratio', 'repeat'] as const;
export type CanvasBackgroundStyle = (typeof CANVAS_BACKGROUND_STYLES)[number];

export const CANVAS_PRESET_COLOR_IDS = ['1', '2', '3', '4', '5', '6'] as const;
export type CanvasPresetColorId = (typeof CANVAS_PRESET_COLOR_IDS)[number];

export interface CanvasResolvedColor {
  preset?: CanvasPresetColorId;
  /** Primary border/stroke accent color (safe hex string). */
  stroke: string;
  /** Subtle card background tint (safe rgba/hex string). */
  fill: string;
  /** Group background tint (lighter than card tint). */
  groupFill: string;
  /** Human-readable label for accessibility / swatches. */
  label: string;
}

/**
 * Obsidian's 6 canonical JSON Canvas preset colors (`"1"`–`"6"`).
 */
export const CANVAS_COLOR_PRESETS: Readonly<Record<CanvasPresetColorId, CanvasResolvedColor>> = {
  '1': {
    preset: '1',
    stroke: '#e03131',
    fill: 'rgba(224, 49, 49, 0.09)',
    groupFill: 'rgba(224, 49, 49, 0.05)',
    label: 'Red',
  },
  '2': {
    preset: '2',
    stroke: '#e8590c',
    fill: 'rgba(232, 89, 12, 0.09)',
    groupFill: 'rgba(232, 89, 12, 0.05)',
    label: 'Orange',
  },
  '3': {
    preset: '3',
    stroke: '#d9a900',
    fill: 'rgba(217, 169, 0, 0.11)',
    groupFill: 'rgba(217, 169, 0, 0.06)',
    label: 'Yellow',
  },
  '4': {
    preset: '4',
    stroke: '#2b8a3e',
    fill: 'rgba(43, 138, 62, 0.09)',
    groupFill: 'rgba(43, 138, 62, 0.05)',
    label: 'Green',
  },
  '5': {
    preset: '5',
    stroke: '#0c8599',
    fill: 'rgba(12, 133, 153, 0.09)',
    groupFill: 'rgba(12, 133, 153, 0.05)',
    label: 'Cyan',
  },
  '6': {
    preset: '6',
    stroke: '#7048e8',
    fill: 'rgba(112, 72, 232, 0.09)',
    groupFill: 'rgba(112, 72, 232, 0.05)',
    label: 'Purple',
  },
};

export type CanvasColor = string;

export interface CanvasNodeBase {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: CanvasColor;
  [key: string]: unknown;
}

export interface CanvasTextNode extends CanvasNodeBase {
  type: 'text';
  text: string;
}

export interface CanvasFileNode extends CanvasNodeBase {
  type: 'file';
  file: string;
  subpath?: string;
}

export interface CanvasLinkNode extends CanvasNodeBase {
  type: 'link';
  url: string;
}

export interface CanvasGroupNode extends CanvasNodeBase {
  type: 'group';
  label?: string;
  background?: string;
  backgroundStyle?: CanvasBackgroundStyle;
}

export interface CanvasUnknownNode extends CanvasNodeBase {
  type: string;
}

export type CanvasNode =
  | CanvasTextNode
  | CanvasFileNode
  | CanvasLinkNode
  | CanvasGroupNode
  | CanvasUnknownNode;

export interface CanvasEdge {
  id: string;
  fromNode: string;
  fromSide?: CanvasSide;
  fromEnd?: CanvasEnd;
  toNode: string;
  toSide?: CanvasSide;
  toEnd?: CanvasEnd;
  color?: CanvasColor;
  label?: string;
  [key: string]: unknown;
}

export interface CanvasDocument {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  [key: string]: unknown;
}

export type CanvasSerializationStyle = 'obsidian-compact' | 'pretty' | 'minified';

export interface CanvasFormatMeta {
  style: CanvasSerializationStyle;
  /** Indentation unit used in `obsidian-compact` or `pretty` style (Obsidian default: `'\t'`). */
  indent: string;
  /** Whether colons in root/pretty keys have a trailing space (`"nodes": [` vs `"nodes":[`). */
  colonSpace: boolean;
  lineEnding: '\n' | '\r\n';
  trailingNewline: boolean;
  /** Whether the original root object explicitly contained the `nodes` key. */
  hasNodesKey: boolean;
  /** Whether the original root object explicitly contained the `edges` key. */
  hasEdgesKey: boolean;
  /** Original insertion order of root keys. */
  rootKeyOrder: string[];
  /** Original key insertion order for each node id. */
  nodeKeyOrders: Record<string, string[]>;
  /** Original key insertion order for each edge id. */
  edgeKeyOrders: Record<string, string[]>;
}

export interface ParsedCanvasSuccess {
  ok: true;
  document: CanvasDocument;
  format: CanvasFormatMeta;
  rawContent: string;
  signature: string;
}

export type CanvasParseErrorCode =
  | 'too_large'
  | 'invalid_json'
  | 'invalid_root'
  | 'invalid_nodes'
  | 'invalid_edges'
  | 'too_many_nodes'
  | 'too_many_edges';

export interface ParsedCanvasFailure {
  ok: false;
  errorCode: CanvasParseErrorCode;
  error: string;
}

export type ParsedCanvasResult = ParsedCanvasSuccess | ParsedCanvasFailure;

export interface ParseCanvasOptions {
  maxBytes?: number;
  maxNodes?: number;
  maxEdges?: number;
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const SIDE_SET: ReadonlySet<string> = new Set(CANVAS_SIDES);
const END_SET: ReadonlySet<string> = new Set(CANVAS_ENDS);
const BG_STYLE_SET: ReadonlySet<string> = new Set(CANVAS_BACKGROUND_STYLES);

/** Obsidian's natural key order for newly created nodes. */
const CANONICAL_NODE_KEY_ORDER = [
  'id',
  'type',
  'text',
  'file',
  'subpath',
  'url',
  'label',
  'background',
  'backgroundStyle',
  'x',
  'y',
  'width',
  'height',
  'color',
] as const;

/** Obsidian's natural key order for newly created edges. */
const CANONICAL_EDGE_KEY_ORDER = [
  'id',
  'fromNode',
  'fromSide',
  'fromEnd',
  'toNode',
  'toSide',
  'toEnd',
  'color',
  'label',
] as const;

export function isCanvasPath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return CANVAS_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function stripCanvasExtension(filePath: string): string {
  return filePath.replace(/\.canvas$/i, '');
}

/**
 * Validates and resolves a JSON Canvas `color` value (`"1"`–`"6"` or `#hex`).
 * Returns `null` for absent or invalid/unsafe color values.
 */
export function resolveCanvasColor(raw: string | undefined | null): CanvasResolvedColor | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(CANVAS_COLOR_PRESETS, trimmed)) {
    return CANVAS_COLOR_PRESETS[trimmed as CanvasPresetColorId];
  }
  if (HEX_COLOR_RE.test(trimmed)) {
    const rgb = hexToRgb(trimmed);
    const fill = rgb ? `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.11)` : `${trimmed}1a`;
    const groupFill = rgb ? `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.06)` : `${trimmed}0f`;
    return {
      stroke: trimmed,
      fill,
      groupFill,
      label: trimmed,
    };
  }
  return null;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const body = hex.slice(1);
  if (body.length === 3) {
    const r = parseInt(body[0]! + body[0]!, 16);
    const g = parseInt(body[1]! + body[1]!, 16);
    const b = parseInt(body[2]! + body[2]!, 16);
    return { r, g, b };
  }
  if (body.length === 6 || body.length === 8) {
    const r = parseInt(body.slice(0, 2), 16);
    const g = parseInt(body.slice(2, 4), 16);
    const b = parseInt(body.slice(4, 6), 16);
    return { r, g, b };
  }
  return null;
}

/**
 * Strict URL validator for JSON Canvas `link` nodes: allows ONLY `http:` and
 * `https:` URLs (blocking `javascript:`, `data:`, `vbscript:`, `file:`, etc.).
 */
export function isSafeCanvasUrl(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function byteLengthUtf8(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

/**
 * Detects the formatting conventions of an existing `.canvas` file so edits
 * produce minimal, style-preserving diffs and no-op saves stay byte-identical.
 */
function detectCanvasFormat(
  rawContent: string,
  rootObj: Record<string, unknown>,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): CanvasFormatMeta {
  const lineEnding: '\n' | '\r\n' = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = rawContent.endsWith('\n');
  const rootKeyOrder = Object.keys(rootObj);
  const hasNodesKey = Object.prototype.hasOwnProperty.call(rootObj, 'nodes');
  const hasEdgesKey = Object.prototype.hasOwnProperty.call(rootObj, 'edges');

  const nodeKeyOrders = Object.create(null) as Record<string, string[]>;
  for (const n of nodes) {
    nodeKeyOrders[n.id] = Object.keys(n);
  }
  const edgeKeyOrders = Object.create(null) as Record<string, string[]>;
  for (const e of edges) {
    edgeKeyOrders[e.id] = Object.keys(e);
  }

  const trimmed = rawContent.trim();
  if (!trimmed.includes('\n')) {
    return {
      style: 'minified',
      indent: '',
      colonSpace: /":\s+/.test(trimmed),
      lineEnding,
      trailingNewline,
      hasNodesKey,
      hasEdgesKey,
      rootKeyOrder,
      nodeKeyOrders,
      edgeKeyOrders,
    };
  }

  const lines = trimmed.split(/\r?\n/);
  // Detect first indented root property line (e.g. `\t"nodes":[` or `  "nodes": [`).
  let indent = '\t';
  let colonSpace = false;
  let foundRootProp = false;
  for (let i = 1; i < lines.length; i++) {
    const m = /^([ \t]+)"[^"\\]*"(:[ ]?)/.exec(lines[i]!);
    if (m) {
      indent = m[1]!;
      colonSpace = m[2] === ': ';
      foundRootProp = true;
      break;
    }
  }

  // Detect Obsidian's compact-item layout: array items serialized on single lines
  // (e.g. `\t\t{"id":"...","type":"text",...}`) or empty root `{\n\t"nodes":[],\n\t"edges":[]\n}`.
  let hasSingleLineItem = false;
  let hasMultiLineItem = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^\{.+\},?$/.test(line)) {
      hasSingleLineItem = true;
    } else if (line === '{') {
      hasMultiLineItem = true;
    }
  }

  let style: CanvasSerializationStyle;
  if (hasSingleLineItem && !hasMultiLineItem) {
    style = 'obsidian-compact';
  } else if (hasMultiLineItem) {
    style = 'pretty';
  } else if (foundRootProp && !colonSpace) {
    // Empty Obsidian canvas: `{\n\t"nodes":[],\n\t"edges":[]\n}`
    style = 'obsidian-compact';
  } else {
    style = 'pretty';
  }

  return {
    style,
    indent,
    colonSpace,
    lineEnding,
    trailingNewline,
    hasNodesKey,
    hasEdgesKey,
    rootKeyOrder,
    nodeKeyOrders,
    edgeKeyOrders,
  };
}

function validateAndCloneNode(raw: unknown, index: number): CanvasNode | string {
  if (!isPlainObject(raw)) {
    return `Node at index ${index} is not an object.`;
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return `Node at index ${index} is missing a string "id".`;
  }
  if (typeof raw.type !== 'string' || raw.type.length === 0) {
    return `Node "${raw.id}" is missing a string "type".`;
  }
  for (const coord of ['x', 'y', 'width', 'height'] as const) {
    if (typeof raw[coord] !== 'number' || !Number.isFinite(raw[coord])) {
      return `Node "${raw.id}" has invalid numeric "${coord}".`;
    }
  }
  if (raw.type === 'text' && typeof raw.text !== 'string') {
    return `Text node "${raw.id}" is missing a string "text" field.`;
  }
  if (raw.type === 'file' && typeof raw.file !== 'string') {
    return `File node "${raw.id}" is missing a string "file" field.`;
  }
  if (raw.type === 'link' && typeof raw.url !== 'string') {
    return `Link node "${raw.id}" is missing a string "url" field.`;
  }
  // Shallow clone preserving insertion order and all unknown keys.
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    cloned[key] = raw[key];
  }
  return cloned as CanvasNode;
}

function validateAndCloneEdge(raw: unknown, index: number): CanvasEdge | string {
  if (!isPlainObject(raw)) {
    return `Edge at index ${index} is not an object.`;
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return `Edge at index ${index} is missing a string "id".`;
  }
  if (typeof raw.fromNode !== 'string' || raw.fromNode.length === 0) {
    return `Edge "${raw.id}" is missing a string "fromNode".`;
  }
  if (typeof raw.toNode !== 'string' || raw.toNode.length === 0) {
    return `Edge "${raw.id}" is missing a string "toNode".`;
  }
  if (raw.fromSide !== undefined && (typeof raw.fromSide !== 'string' || !SIDE_SET.has(raw.fromSide))) {
    return `Edge "${raw.id}" has invalid "fromSide".`;
  }
  if (raw.toSide !== undefined && (typeof raw.toSide !== 'string' || !SIDE_SET.has(raw.toSide))) {
    return `Edge "${raw.id}" has invalid "toSide".`;
  }
  if (raw.fromEnd !== undefined && (typeof raw.fromEnd !== 'string' || !END_SET.has(raw.fromEnd))) {
    return `Edge "${raw.id}" has invalid "fromEnd".`;
  }
  if (raw.toEnd !== undefined && (typeof raw.toEnd !== 'string' || !END_SET.has(raw.toEnd))) {
    return `Edge "${raw.id}" has invalid "toEnd".`;
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    cloned[key] = raw[key];
  }
  return cloned as CanvasEdge;
}

/**
 * Computes a deterministic signature of a `CanvasDocument` (including unknown
 * keys and ordering) so callers can reliably tell whether any edit occurred.
 */
export function computeCanvasSignature(doc: CanvasDocument): string {
  return JSON.stringify(doc);
}

/**
 * Parses a JSON Canvas 1.0 `.canvas` file, enforcing byte/node/edge limits and
 * capturing formatting metadata for byte-identical no-op saves and minimal diffs.
 */
export function parseCanvasDocument(
  rawContent: string,
  opts: ParseCanvasOptions = {},
): ParsedCanvasResult {
  const maxBytes = opts.maxBytes ?? MAX_CANVAS_FILE_BYTES;
  const maxNodes = opts.maxNodes ?? MAX_CANVAS_NODES;
  const maxEdges = opts.maxEdges ?? MAX_CANVAS_EDGES;

  const bytes = byteLengthUtf8(rawContent);
  if (bytes > maxBytes) {
    return {
      ok: false,
      errorCode: 'too_large',
      error: `Canvas file exceeds maximum size (${Math.round(bytes / 1024)} KB > ${Math.round(maxBytes / 1024)} KB).`,
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawContent);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'invalid_json',
      error: `Invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}.`,
    };
  }

  if (!isPlainObject(parsedRaw)) {
    return {
      ok: false,
      errorCode: 'invalid_root',
      error: 'Canvas root must be a JSON object.',
    };
  }

  const rawNodes = parsedRaw.nodes;
  if (rawNodes !== undefined && !Array.isArray(rawNodes)) {
    return {
      ok: false,
      errorCode: 'invalid_nodes',
      error: 'Canvas "nodes" field must be an array.',
    };
  }
  if (Array.isArray(rawNodes) && rawNodes.length > maxNodes) {
    return {
      ok: false,
      errorCode: 'too_many_nodes',
      error: `Canvas has too many nodes (${rawNodes.length} > ${maxNodes}).`,
    };
  }

  const rawEdges = parsedRaw.edges;
  if (rawEdges !== undefined && !Array.isArray(rawEdges)) {
    return {
      ok: false,
      errorCode: 'invalid_edges',
      error: 'Canvas "edges" field must be an array.',
    };
  }
  if (Array.isArray(rawEdges) && rawEdges.length > maxEdges) {
    return {
      ok: false,
      errorCode: 'too_many_edges',
      error: `Canvas has too many edges (${rawEdges.length} > ${maxEdges}).`,
    };
  }

  const nodes: CanvasNode[] = [];
  if (Array.isArray(rawNodes)) {
    for (let i = 0; i < rawNodes.length; i++) {
      const checked = validateAndCloneNode(rawNodes[i], i);
      if (typeof checked === 'string') {
        return { ok: false, errorCode: 'invalid_nodes', error: checked };
      }
      nodes.push(checked);
    }
  }

  const edges: CanvasEdge[] = [];
  if (Array.isArray(rawEdges)) {
    for (let i = 0; i < rawEdges.length; i++) {
      const checked = validateAndCloneEdge(rawEdges[i], i);
      if (typeof checked === 'string') {
        return { ok: false, errorCode: 'invalid_edges', error: checked };
      }
      edges.push(checked);
    }
  }

  // Reconstruct root preserving original key order and all unknown root keys.
  const doc: Record<string, unknown> = {};
  for (const key of Object.keys(parsedRaw)) {
    if (key === 'nodes') {
      doc.nodes = nodes;
    } else if (key === 'edges') {
      doc.edges = edges;
    } else {
      doc[key] = parsedRaw[key];
    }
  }
  if (!Object.prototype.hasOwnProperty.call(doc, 'nodes')) {
    doc.nodes = nodes;
  }
  if (!Object.prototype.hasOwnProperty.call(doc, 'edges')) {
    doc.edges = edges;
  }

  const format = detectCanvasFormat(rawContent, parsedRaw, nodes, edges);
  const document = doc as CanvasDocument;

  return {
    ok: true,
    document,
    format,
    rawContent,
    signature: computeCanvasSignature(document),
  };
}

/**
 * Reorders an object's keys so previously existing keys keep their original
 * insertion order, canonical known keys follow in Obsidian order, and any
 * remaining extra/unknown keys follow after that.
 */
function orderRecordKeys<T extends Record<string, unknown>>(
  record: T,
  originalOrder: readonly string[] | undefined,
  canonicalOrder: readonly string[],
): T {
  const out: Record<string, unknown> = {};
  const seen = new Set<string>();

  if (Array.isArray(originalOrder)) {
    for (const k of originalOrder) {
      if (Object.prototype.hasOwnProperty.call(record, k) && record[k] !== undefined) {
        out[k] = record[k];
        seen.add(k);
      }
    }
  }
  for (const k of canonicalOrder) {
    if (!seen.has(k) && Object.prototype.hasOwnProperty.call(record, k) && record[k] !== undefined) {
      out[k] = record[k];
      seen.add(k);
    }
  }
  for (const k of Object.keys(record)) {
    if (!seen.has(k) && record[k] !== undefined) {
      out[k] = record[k];
      seen.add(k);
    }
  }
  return out as T;
}

function buildOrderedRootForSerialization(
  parsed: ParsedCanvasSuccess,
  nextDoc: CanvasDocument,
): Record<string, unknown> {
  const { format } = parsed;
  const orderedNodes = nextDoc.nodes.map((node) =>
    orderRecordKeys(
      node,
      Object.hasOwn(format.nodeKeyOrders, node.id) ? format.nodeKeyOrders[node.id] : undefined,
      CANONICAL_NODE_KEY_ORDER,
    ),
  );
  const orderedEdges = nextDoc.edges.map((edge) =>
    orderRecordKeys(
      edge,
      Object.hasOwn(format.edgeKeyOrders, edge.id) ? format.edgeKeyOrders[edge.id] : undefined,
      CANONICAL_EDGE_KEY_ORDER,
    ),
  );

  // Merge root unknown keys from both baseline and nextDoc (nextDoc wins on conflict).
  const mergedRoot: Record<string, unknown> = {};
  for (const key of Object.keys(parsed.document)) {
    if (key !== 'nodes' && key !== 'edges') {
      mergedRoot[key] = parsed.document[key];
    }
  }
  for (const key of Object.keys(nextDoc)) {
    if (key !== 'nodes' && key !== 'edges') {
      mergedRoot[key] = nextDoc[key];
    }
  }

  const includeNodes = format.hasNodesKey || orderedNodes.length > 0;
  const includeEdges = format.hasEdgesKey || orderedEdges.length > 0;
  if (includeNodes) mergedRoot.nodes = orderedNodes;
  if (includeEdges) mergedRoot.edges = orderedEdges;

  return orderRecordKeys(mergedRoot, format.rootKeyOrder, ['nodes', 'edges']);
}

function serializeObsidianCompact(
  rootObj: Record<string, unknown>,
  indent: string,
  colonSpace: boolean,
  lineEnding: '\n' | '\r\n',
): string {
  const keys = Object.keys(rootObj);
  if (keys.length === 0) return '{}';

  const sep = colonSpace ? ': ' : ':';
  const lines: string[] = ['{'];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = rootObj[key];
    const comma = i < keys.length - 1 ? ',' : '';

    if ((key === 'nodes' || key === 'edges') && Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${indent}${JSON.stringify(key)}${sep}[]${comma}`);
      } else {
        lines.push(`${indent}${JSON.stringify(key)}${sep}[`);
        for (let j = 0; j < val.length; j++) {
          const itemComma = j < val.length - 1 ? ',' : '';
          lines.push(`${indent}${indent}${JSON.stringify(val[j])}${itemComma}`);
        }
        lines.push(`${indent}]${comma}`);
      }
    } else if (isPlainObject(val) || Array.isArray(val)) {
      // Preserve unknown root object/array cleanly indented at root level.
      const nested = JSON.stringify(val, null, indent);
      const indentedNested = nested
        .split('\n')
        .map((line, idx) => (idx === 0 ? line : `${indent}${line}`))
        .join(lineEnding);
      lines.push(`${indent}${JSON.stringify(key)}${sep}${indentedNested}${comma}`);
    } else {
      lines.push(`${indent}${JSON.stringify(key)}${sep}${JSON.stringify(val)}${comma}`);
    }
  }
  lines.push('}');
  return lines.join(lineEnding);
}

/**
 * Serializes a JSON Canvas document back to text.
 *
 * Guarantees:
 * - If `nextDocument` is omitted or has the same canonical signature as
 *   `parsed`, returns `parsed.rawContent` verbatim (byte-identical no-op save).
 * - Otherwise writes in the exact style, indentation, key order, line ending,
 *   and trailing newline of the original file while preserving all unknown keys.
 */
export function serializeCanvasDocument(
  parsed: ParsedCanvasSuccess,
  nextDocument?: CanvasDocument,
): string {
  const target = nextDocument ?? parsed.document;
  if (computeCanvasSignature(target) === parsed.signature) {
    return parsed.rawContent;
  }

  const rootObj = buildOrderedRootForSerialization(parsed, target);
  const { style, indent, colonSpace, lineEnding, trailingNewline } = parsed.format;

  let body: string;
  if (style === 'minified') {
    body = JSON.stringify(rootObj);
  } else if (style === 'obsidian-compact') {
    body = serializeObsidianCompact(rootObj, indent || '\t', colonSpace, lineEnding);
  } else {
    const json = JSON.stringify(rootObj, null, indent || '\t');
    body = lineEnding === '\r\n' ? json.replace(/\n/g, '\r\n') : json;
  }

  return trailingNewline ? `${body}${lineEnding}` : body;
}

/**
 * Creates a brand-new empty `.canvas` file in Obsidian's exact native format
 * (tab-indented `nodes` and `edges` arrays).
 */
export function createNewCanvasContent(): string {
  return '{\n\t"nodes":[],\n\t"edges":[]\n}';
}

/**
 * Builds a unique vault-relative `.canvas` path for "New canvas" creation.
 */
export function buildNewCanvasPath(opts?: {
  folder?: string;
  customName?: string | null;
  existingPaths?: readonly string[];
}): string {
  const folder = (opts?.folder ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const rawName = (opts?.customName ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

  const baseInput = rawName || 'Untitled';
  const hasExplicitFolder = baseInput.includes('/');
  const combined = hasExplicitFolder ? baseInput : folder ? `${folder}/${baseInput}` : baseInput;
  const withExt = /\.canvas$/i.test(combined) ? combined : `${combined}.canvas`;

  const existing = new Set((opts?.existingPaths ?? []).map((p) => p.toLowerCase()));
  if (!existing.has(withExt.toLowerCase())) {
    return withExt;
  }

  const stem = withExt.slice(0, -'.canvas'.length);
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${stem} ${n}.canvas`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${stem} ${Date.now()}.canvas`;
}

/**
 * Generates an Obsidian-compatible 16-character lowercase hex identifier.
 */
export function generateCanvasId(existingIds?: ReadonlySet<string>): string {
  const nextHex16 = (): string => {
    const bytes = new Uint8Array(8);
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 8; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i]!.toString(16).padStart(2, '0');
    }
    return out;
  };

  for (let attempt = 0; attempt < 16; attempt++) {
    const id = nextHex16();
    if (!existingIds || !existingIds.has(id)) return id;
  }
  return `${Date.now().toString(16)}${nextHex16()}`.slice(0, 16);
}

// ---------------------------------------------------------------------------
// Immutable Editing Primitives (preserve all unknown keys & untouched items)
// ---------------------------------------------------------------------------

function allIds(doc: CanvasDocument): Set<string> {
  const ids = new Set<string>();
  for (const n of doc.nodes) ids.add(n.id);
  for (const e of doc.edges) ids.add(e.id);
  return ids;
}

export function moveCanvasNode(
  doc: CanvasDocument,
  nodeId: string,
  x: number,
  y: number,
): CanvasDocument {
  const rx = Math.round(x);
  const ry = Math.round(y);
  let changed = false;
  const nodes = doc.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    if (node.x === rx && node.y === ry) return node;
    changed = true;
    return { ...node, x: rx, y: ry };
  });
  return changed ? { ...doc, nodes } : doc;
}

export function resizeCanvasNode(
  doc: CanvasDocument,
  nodeId: string,
  rect: { x: number; y: number; width: number; height: number },
): CanvasDocument {
  const rx = Math.round(rect.x);
  const ry = Math.round(rect.y);
  const rw = Math.max(MIN_CANVAS_NODE_WIDTH, Math.round(rect.width));
  const rh = Math.max(MIN_CANVAS_NODE_HEIGHT, Math.round(rect.height));
  let changed = false;
  const nodes = doc.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    if (node.x === rx && node.y === ry && node.width === rw && node.height === rh) return node;
    changed = true;
    return { ...node, x: rx, y: ry, width: rw, height: rh };
  });
  return changed ? { ...doc, nodes } : doc;
}

export interface CanvasNodePatch {
  text?: string;
  file?: string;
  subpath?: string | null;
  url?: string;
  label?: string | null;
  color?: CanvasColor | null;
  background?: string | null;
  backgroundStyle?: CanvasBackgroundStyle | null;
}

export function updateCanvasNode(
  doc: CanvasDocument,
  nodeId: string,
  patch: CanvasNodePatch,
): CanvasDocument {
  let changed = false;
  const nodes = doc.nodes.map((node) => {
    if (node.id !== nodeId) return node;
    const next: Record<string, unknown> = { ...node };
    const applyOptional = (key: string, val: string | null | undefined): void => {
      if (val === undefined) return;
      if (val === null || val === '') {
        if (Object.prototype.hasOwnProperty.call(next, key)) {
          delete next[key];
          changed = true;
        }
      } else if (next[key] !== val) {
        next[key] = val;
        changed = true;
      }
    };
    if (patch.text !== undefined && node.type === 'text' && next.text !== patch.text) {
      next.text = patch.text;
      changed = true;
    }
    if (patch.file !== undefined && node.type === 'file' && next.file !== patch.file) {
      next.file = patch.file;
      changed = true;
    }
    if (patch.url !== undefined && node.type === 'link' && next.url !== patch.url) {
      next.url = patch.url;
      changed = true;
    }
    if (node.type === 'file') {
      applyOptional('subpath', patch.subpath);
    }
    if (node.type === 'group') {
      applyOptional('label', patch.label);
      applyOptional('background', patch.background);
      if (patch.backgroundStyle !== undefined) {
        if (patch.backgroundStyle === null) {
          if (Object.prototype.hasOwnProperty.call(next, 'backgroundStyle')) {
            delete next.backgroundStyle;
            changed = true;
          }
        } else if (BG_STYLE_SET.has(patch.backgroundStyle) && next.backgroundStyle !== patch.backgroundStyle) {
          next.backgroundStyle = patch.backgroundStyle;
          changed = true;
        }
      }
    }
    applyOptional('color', patch.color);
    return next as CanvasNode;
  });
  return changed ? { ...doc, nodes } : doc;
}

export function addCanvasTextNode(
  doc: CanvasDocument,
  opts: { x: number; y: number; width?: number; height?: number; text?: string; color?: CanvasColor; id?: string },
): { document: CanvasDocument; node: CanvasTextNode } {
  const id = opts.id ?? generateCanvasId(allIds(doc));
  const node: CanvasTextNode = {
    id,
    type: 'text',
    text: opts.text ?? '',
    x: Math.round(opts.x),
    y: Math.round(opts.y),
    width: Math.max(MIN_CANVAS_NODE_WIDTH, Math.round(opts.width ?? 260)),
    height: Math.max(MIN_CANVAS_NODE_HEIGHT, Math.round(opts.height ?? 140)),
    ...(opts.color ? { color: opts.color } : {}),
  };
  return {
    document: { ...doc, nodes: [...doc.nodes, node] },
    node,
  };
}

export function addCanvasFileNode(
  doc: CanvasDocument,
  opts: {
    x: number;
    y: number;
    width?: number;
    height?: number;
    file: string;
    subpath?: string;
    color?: CanvasColor;
    id?: string;
  },
): { document: CanvasDocument; node: CanvasFileNode } {
  const id = opts.id ?? generateCanvasId(allIds(doc));
  const node: CanvasFileNode = {
    id,
    type: 'file',
    file: opts.file,
    ...(opts.subpath ? { subpath: opts.subpath.startsWith('#') ? opts.subpath : `#${opts.subpath}` } : {}),
    x: Math.round(opts.x),
    y: Math.round(opts.y),
    width: Math.max(MIN_CANVAS_NODE_WIDTH, Math.round(opts.width ?? 320)),
    height: Math.max(MIN_CANVAS_NODE_HEIGHT, Math.round(opts.height ?? 240)),
    ...(opts.color ? { color: opts.color } : {}),
  };
  return {
    document: { ...doc, nodes: [...doc.nodes, node] },
    node,
  };
}

export function addCanvasLinkNode(
  doc: CanvasDocument,
  opts: { x: number; y: number; width?: number; height?: number; url: string; color?: CanvasColor; id?: string },
): { document: CanvasDocument; node: CanvasLinkNode } {
  const id = opts.id ?? generateCanvasId(allIds(doc));
  const node: CanvasLinkNode = {
    id,
    type: 'link',
    url: opts.url.trim(),
    x: Math.round(opts.x),
    y: Math.round(opts.y),
    width: Math.max(MIN_CANVAS_NODE_WIDTH, Math.round(opts.width ?? 300)),
    height: Math.max(MIN_CANVAS_NODE_HEIGHT, Math.round(opts.height ?? 120)),
    ...(opts.color ? { color: opts.color } : {}),
  };
  return {
    document: { ...doc, nodes: [...doc.nodes, node] },
    node,
  };
}

export function addCanvasGroupNode(
  doc: CanvasDocument,
  opts: { x: number; y: number; width?: number; height?: number; label?: string; color?: CanvasColor; id?: string },
): { document: CanvasDocument; node: CanvasGroupNode } {
  const id = opts.id ?? generateCanvasId(allIds(doc));
  const node: CanvasGroupNode = {
    id,
    type: 'group',
    ...(opts.label ? { label: opts.label } : {}),
    x: Math.round(opts.x),
    y: Math.round(opts.y),
    width: Math.max(160, Math.round(opts.width ?? 420)),
    height: Math.max(100, Math.round(opts.height ?? 300)),
    ...(opts.color ? { color: opts.color } : {}),
  };
  // Insert groups at the beginning of `nodes` so they render behind regular cards (z-index order).
  return {
    document: { ...doc, nodes: [node, ...doc.nodes] },
    node,
  };
}

export function deleteCanvasNode(doc: CanvasDocument, nodeId: string): CanvasDocument {
  const nodes = doc.nodes.filter((n) => n.id !== nodeId);
  if (nodes.length === doc.nodes.length) return doc;
  const edges = doc.edges.filter((e) => e.fromNode !== nodeId && e.toNode !== nodeId);
  return { ...doc, nodes, edges };
}

export function addCanvasEdge(
  doc: CanvasDocument,
  opts: {
    fromNode: string;
    fromSide?: CanvasSide;
    fromEnd?: CanvasEnd;
    toNode: string;
    toSide?: CanvasSide;
    toEnd?: CanvasEnd;
    color?: CanvasColor;
    label?: string;
    id?: string;
  },
): { document: CanvasDocument; edge: CanvasEdge } {
  const id = opts.id ?? generateCanvasId(allIds(doc));
  const edge: CanvasEdge = {
    id,
    fromNode: opts.fromNode,
    ...(opts.fromSide ? { fromSide: opts.fromSide } : {}),
    ...(opts.fromEnd && opts.fromEnd !== 'none' ? { fromEnd: opts.fromEnd } : {}),
    toNode: opts.toNode,
    ...(opts.toSide ? { toSide: opts.toSide } : {}),
    ...(opts.toEnd && opts.toEnd !== 'arrow' ? { toEnd: opts.toEnd } : {}),
    ...(opts.color ? { color: opts.color } : {}),
    ...(opts.label ? { label: opts.label } : {}),
  };
  return {
    document: { ...doc, edges: [...doc.edges, edge] },
    edge,
  };
}

export interface CanvasEdgePatch {
  fromSide?: CanvasSide | null;
  fromEnd?: CanvasEnd | null;
  toSide?: CanvasSide | null;
  toEnd?: CanvasEnd | null;
  color?: CanvasColor | null;
  label?: string | null;
}

export function updateCanvasEdge(
  doc: CanvasDocument,
  edgeId: string,
  patch: CanvasEdgePatch,
): CanvasDocument {
  let changed = false;
  const edges = doc.edges.map((edge) => {
    if (edge.id !== edgeId) return edge;
    const next: Record<string, unknown> = { ...edge };
    const applyOpt = (key: string, val: string | null | undefined): void => {
      if (val === undefined) return;
      if (val === null || val === '') {
        if (Object.prototype.hasOwnProperty.call(next, key)) {
          delete next[key];
          changed = true;
        }
      } else if (next[key] !== val) {
        next[key] = val;
        changed = true;
      }
    };
    applyOpt('fromSide', patch.fromSide);
    applyOpt('fromEnd', patch.fromEnd);
    applyOpt('toSide', patch.toSide);
    applyOpt('toEnd', patch.toEnd);
    applyOpt('color', patch.color);
    applyOpt('label', patch.label);
    return next as CanvasEdge;
  });
  return changed ? { ...doc, edges } : doc;
}

export function deleteCanvasEdge(doc: CanvasDocument, edgeId: string): CanvasDocument {
  const edges = doc.edges.filter((e) => e.id !== edgeId);
  if (edges.length === doc.edges.length) return doc;
  return { ...doc, edges };
}

// ---------------------------------------------------------------------------
// Shared Geometry Helpers (used by interactive canvas & static SVG renderer)
// ---------------------------------------------------------------------------

export interface CanvasBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export function computeCanvasBounds(doc: CanvasDocument): CanvasBounds | null {
  if (doc.nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of doc.nodes) {
    // Account for group floating label tab above group top edge
    const extraTop = n.type === 'group' && typeof n.label === 'string' && n.label.trim() ? 28 : 0;
    if (n.x < minX) minX = n.x;
    if (n.y - extraTop < minY) minY = n.y - extraTop;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export function canvasNodeSideAnchor(node: CanvasNodeBase, side: CanvasSide): CanvasPoint {
  switch (side) {
    case 'top':
      return { x: node.x + node.width / 2, y: node.y };
    case 'right':
      return { x: node.x + node.width, y: node.y + node.height / 2 };
    case 'bottom':
      return { x: node.x + node.width / 2, y: node.y + node.height };
    case 'left':
      return { x: node.x, y: node.y + node.height / 2 };
  }
}

export function sideNormal(side: CanvasSide): CanvasPoint {
  switch (side) {
    case 'top':
      return { x: 0, y: -1 };
    case 'right':
      return { x: 1, y: 0 };
    case 'bottom':
      return { x: 0, y: 1 };
    case 'left':
      return { x: -1, y: 0 };
  }
}

export function inferBestCanvasSide(from: CanvasNodeBase, to: CanvasNodeBase): CanvasSide {
  const fcx = from.x + from.width / 2;
  const fcy = from.y + from.height / 2;
  const tcx = to.x + to.width / 2;
  const tcy = to.y + to.height / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 'right' : 'left';
  }
  return dy >= 0 ? 'bottom' : 'top';
}

export interface CanvasEdgeGeometry {
  from: CanvasPoint;
  to: CanvasPoint;
  cp1: CanvasPoint;
  cp2: CanvasPoint;
  fromSide: CanvasSide;
  toSide: CanvasSide;
  fromEnd: CanvasEnd;
  toEnd: CanvasEnd;
  /** Cubic Bézier SVG `d` path string. */
  pathD: string;
  /** Midpoint along the Bézier curve (`t = 0.5`) for label placement. */
  labelPoint: CanvasPoint;
  /** Optional SVG polygon/path points for arrowhead at `to` end. */
  toArrowPath: string | null;
  /** Optional SVG polygon/path points for arrowhead at `from` end. */
  fromArrowPath: string | null;
}

function buildArrowheadPath(tip: CanvasPoint, fromPoint: CanvasPoint, size = 10): string {
  const dx = tip.x - fromPoint.x;
  const dy = tip.y - fromPoint.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const backX = tip.x - ux * size;
  const backY = tip.y - uy * size;
  const halfW = size * 0.48;
  const p1x = backX + px * halfW;
  const p1y = backY + py * halfW;
  const p2x = backX - px * halfW;
  const p2y = backY - py * halfW;
  return `M ${tip.x.toFixed(1)} ${tip.y.toFixed(1)} L ${p1x.toFixed(1)} ${p1y.toFixed(1)} L ${p2x.toFixed(1)} ${p2y.toFixed(1)} Z`;
}

/**
 * Computes anchor points, smooth cubic Bézier path, midpoint label position,
 * and endpoint arrowheads for an edge between two canvas nodes.
 */
export function computeCanvasEdgeGeometry(
  fromNode: CanvasNodeBase,
  toNode: CanvasNodeBase,
  edge: Pick<CanvasEdge, 'fromSide' | 'toSide' | 'fromEnd' | 'toEnd'>,
): CanvasEdgeGeometry {
  const fromSide: CanvasSide = edge.fromSide ?? inferBestCanvasSide(fromNode, toNode);
  const toSide: CanvasSide = edge.toSide ?? inferBestCanvasSide(toNode, fromNode);
  // JSON Canvas 1.0 defaults: `fromEnd` = `'none'`, `toEnd` = `'arrow'`.
  const fromEnd: CanvasEnd = edge.fromEnd ?? 'none';
  const toEnd: CanvasEnd = edge.toEnd ?? 'arrow';

  const from = canvasNodeSideAnchor(fromNode, fromSide);
  const to = canvasNodeSideAnchor(toNode, toSide);
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const offset = Math.max(36, Math.min(180, dist * 0.35));

  const nFrom = sideNormal(fromSide);
  const nTo = sideNormal(toSide);

  const cp1: CanvasPoint = { x: from.x + nFrom.x * offset, y: from.y + nFrom.y * offset };
  const cp2: CanvasPoint = { x: to.x + nTo.x * offset, y: to.y + nTo.y * offset };

  const pathD = `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${cp1.x.toFixed(1)} ${cp1.y.toFixed(1)}, ${cp2.x.toFixed(1)} ${cp2.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;

  // Cubic Bézier midpoint at t = 0.5: (P0 + 3*P1 + 3*P2 + P3) / 8
  const labelPoint: CanvasPoint = {
    x: (from.x + 3 * cp1.x + 3 * cp2.x + to.x) / 8,
    y: (from.y + 3 * cp1.y + 3 * cp2.y + to.y) / 8,
  };

  // Tangent at t = 1 is along (to - cp2); tangent at t = 0 pointing outward is along (from - cp1).
  const toArrowPath = toEnd === 'arrow' ? buildArrowheadPath(to, cp2) : null;
  const fromArrowPath = fromEnd === 'arrow' ? buildArrowheadPath(from, cp1) : null;

  return {
    from,
    to,
    cp1,
    cp2,
    fromSide,
    toSide,
    fromEnd,
    toEnd,
    pathD,
    labelPoint,
    toArrowPath,
    fromArrowPath,
  };
}
