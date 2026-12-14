/**
 * PA-302: Customizable Goodnotes-style Pen & Highlighter thickness slots (3),
 * color slots (4), and recent color history, persisted in `localStorage`.
 */

export type InkCustomizableTool = 'pen' | 'highlighter';
export type ThicknessSlotIndex = 0 | 1 | 2;
export type ColorSlotIndex = 0 | 1 | 2 | 3;

export interface InkToolColorPreset {
  readonly id: string;
  readonly label: string;
  readonly hex: string;
}

export interface InkToolSlotConfig {
  thicknessesMm: [number, number, number];
  activeThicknessIndex: ThicknessSlotIndex;
  colors: [string, string, string, string];
  activeColorIndex: ColorSlotIndex;
  colorHistory: string[];
}

export interface InkToolSlotsPref {
  pen: InkToolSlotConfig;
  highlighter: InkToolSlotConfig;
}

export const INK_TOOL_SLOTS_STORAGE_KEY = 'pocketagent:ink-tool-slots:v1';
export const MAX_COLOR_HISTORY = 15;

export const THICKNESS_RANGES: Readonly<
  Record<InkCustomizableTool, { readonly minMm: number; readonly maxMm: number; readonly stepMm: number }>
> = {
  pen: { minMm: 0.2, maxMm: 4.0, stepMm: 0.05 },
  highlighter: { minMm: 2.0, maxMm: 14.0, stepMm: 0.5 },
};

export const PEN_COLOR_PRESETS: readonly InkToolColorPreset[] = [
  { id: 'ink', label: 'Ink Black', hex: '#111827' },
  { id: 'slate', label: 'Slate', hex: '#4b5563' },
  { id: 'silver', label: 'Silver', hex: '#9ca3af' },
  { id: 'light-gray', label: 'Light Gray', hex: '#d1d5db' },
  { id: 'white', label: 'White', hex: '#ffffff' },
  { id: 'purple', label: 'Purple', hex: '#7e22ce' },
  { id: 'red', label: 'Red', hex: '#dc2626' },
  { id: 'orange', label: 'Orange', hex: '#f97316' },
  { id: 'gold', label: 'Gold', hex: '#eab308' },
  { id: 'pink', label: 'Pink', hex: '#ec4899' },
  { id: 'blue', label: 'Blue', hex: '#2563eb' },
  { id: 'cobalt', label: 'Cobalt', hex: '#1d4ed8' },
  { id: 'green', label: 'Green', hex: '#16a34a' },
  { id: 'teal', label: 'Teal', hex: '#0d9488' },
  { id: 'sepia', label: 'Sepia', hex: '#78350f' },
];

export const HIGHLIGHTER_COLOR_PRESETS: readonly InkToolColorPreset[] = [
  { id: 'yellow', label: 'Yellow', hex: '#fde047' },
  { id: 'lemon', label: 'Lemon', hex: '#fef08a' },
  { id: 'peach', label: 'Peach', hex: '#fdba74' },
  { id: 'coral', label: 'Coral', hex: '#fca5a5' },
  { id: 'rose', label: 'Rose', hex: '#f9a8d4' },
  { id: 'mint', label: 'Mint', hex: '#86efac' },
  { id: 'sage', label: 'Sage', hex: '#bbf7d0' },
  { id: 'aqua', label: 'Aqua', hex: '#67e8f9' },
  { id: 'sky', label: 'Sky', hex: '#93c5fd' },
  { id: 'periwinkle', label: 'Periwinkle', hex: '#a5b4fc' },
  { id: 'lavender', label: 'Lavender', hex: '#d8b4fe' },
  { id: 'orchid', label: 'Orchid', hex: '#f0abfc' },
  { id: 'mist', label: 'Mist', hex: '#cbd5e1' },
  { id: 'apricot', label: 'Apricot', hex: '#fed7aa' },
  { id: 'butter', label: 'Butter', hex: '#fde68a' },
];

export const DEFAULT_INK_TOOL_SLOTS_PREF: InkToolSlotsPref = {
  pen: {
    thicknessesMm: [0.5, 1.0, 1.8],
    activeThicknessIndex: 1,
    colors: ['#dc2626', '#2563eb', '#111827', '#16a34a'],
    activeColorIndex: 2,
    colorHistory: ['#111827', '#2563eb', '#dc2626', '#16a34a'],
  },
  highlighter: {
    thicknessesMm: [3.5, 6.5, 10.5],
    activeThicknessIndex: 1,
    colors: ['#fde047', '#86efac', '#93c5fd', '#f9a8d4'],
    activeColorIndex: 0,
    colorHistory: ['#fde047', '#86efac', '#93c5fd', '#f9a8d4'],
  },
};

function cloneDefaults(): InkToolSlotsPref {
  return {
    pen: {
      thicknessesMm: [...DEFAULT_INK_TOOL_SLOTS_PREF.pen.thicknessesMm] as [number, number, number],
      activeThicknessIndex: DEFAULT_INK_TOOL_SLOTS_PREF.pen.activeThicknessIndex,
      colors: [...DEFAULT_INK_TOOL_SLOTS_PREF.pen.colors] as [string, string, string, string],
      activeColorIndex: DEFAULT_INK_TOOL_SLOTS_PREF.pen.activeColorIndex,
      colorHistory: [...DEFAULT_INK_TOOL_SLOTS_PREF.pen.colorHistory],
    },
    highlighter: {
      thicknessesMm: [...DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.thicknessesMm] as [number, number, number],
      activeThicknessIndex: DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.activeThicknessIndex,
      colors: [...DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.colors] as [string, string, string, string],
      activeColorIndex: DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.activeColorIndex,
      colorHistory: [...DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.colorHistory],
    },
  };
}

/** Validates and canonicalizes `#rgb` or `#rrggbb` into lowercase `#rrggbb`. */
export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  const shortMatch = /^#?([0-9a-f]{3})$/.exec(trimmed);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1]!.split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const fullMatch = /^#?([0-9a-f]{6})$/.exec(trimmed);
  if (fullMatch) {
    return `#${fullMatch[1]}`;
  }
  return null;
}

export function clampThicknessMm(tool: InkCustomizableTool, mm: number): number {
  const { minMm, maxMm, stepMm } = THICKNESS_RANGES[tool];
  if (!Number.isFinite(mm)) return DEFAULT_INK_TOOL_SLOTS_PREF[tool].thicknessesMm[1];
  const clamped = Math.max(minMm, Math.min(maxMm, mm));
  const snapped = Math.round(clamped / stepMm) * stepMm;
  return Math.round(snapped * 100) / 100;
}

/**
 * Converts a user-facing stroke thickness in millimeters (referenced to a 612pt
 * US-Letter page where 1 mm = 72/25.4 pt) into absolute page PDF points.
 */
export function mmToPageWidthPt(mm: number, pageWidthPt: number): number {
  const safeMm = Number.isFinite(mm) && mm > 0 ? mm : 1.0;
  const pageScale = Math.max(
    0.75,
    Math.min(3.5, (Number.isFinite(pageWidthPt) && pageWidthPt > 0 ? pageWidthPt : 612) / 612),
  );
  const pt = safeMm * (72 / 25.4) * pageScale;
  return Math.max(0.4, Math.round(pt * 10) / 10);
}

export function formatThicknessMm(mm: number): string {
  const safe = Number.isFinite(mm) ? Math.round(mm * 100) / 100 : 1;
  const hundredths = Math.round(safe * 100) % 10;
  return hundredths === 0 ? `${safe.toFixed(1)} mm` : `${safe.toFixed(2)} mm`;
}

/** Returns true for bright swatches so icons/chevrons overlaid on them stay legible. */
export function isLightHexColor(hex: string): boolean {
  const norm = normalizeHexColor(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.62;
}

function sanitizeToolConfig(
  tool: InkCustomizableTool,
  raw: unknown,
  fallback: InkToolSlotConfig,
): InkToolSlotConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      thicknessesMm: [...fallback.thicknessesMm] as [number, number, number],
      activeThicknessIndex: fallback.activeThicknessIndex,
      colors: [...fallback.colors] as [string, string, string, string],
      activeColorIndex: fallback.activeColorIndex,
      colorHistory: [...fallback.colorHistory],
    };
  }
  const rec = raw as Record<string, unknown>;

  const rawWidths = Array.isArray(rec.thicknessesMm) ? rec.thicknessesMm : [];
  const thicknessesMm: [number, number, number] = [
    typeof rawWidths[0] === 'number' && Number.isFinite(rawWidths[0])
      ? clampThicknessMm(tool, rawWidths[0])
      : fallback.thicknessesMm[0],
    typeof rawWidths[1] === 'number' && Number.isFinite(rawWidths[1])
      ? clampThicknessMm(tool, rawWidths[1])
      : fallback.thicknessesMm[1],
    typeof rawWidths[2] === 'number' && Number.isFinite(rawWidths[2])
      ? clampThicknessMm(tool, rawWidths[2])
      : fallback.thicknessesMm[2],
  ];

  const activeThicknessIndex: ThicknessSlotIndex =
    rec.activeThicknessIndex === 0 || rec.activeThicknessIndex === 1 || rec.activeThicknessIndex === 2
      ? rec.activeThicknessIndex
      : fallback.activeThicknessIndex;

  const rawColors = Array.isArray(rec.colors) ? rec.colors : [];
  const colors: [string, string, string, string] = [
    normalizeHexColor(rawColors[0]) ?? fallback.colors[0],
    normalizeHexColor(rawColors[1]) ?? fallback.colors[1],
    normalizeHexColor(rawColors[2]) ?? fallback.colors[2],
    normalizeHexColor(rawColors[3]) ?? fallback.colors[3],
  ];

  const activeColorIndex: ColorSlotIndex =
    rec.activeColorIndex === 0 ||
    rec.activeColorIndex === 1 ||
    rec.activeColorIndex === 2 ||
    rec.activeColorIndex === 3
      ? rec.activeColorIndex
      : fallback.activeColorIndex;

  const rawHistory = Array.isArray(rec.colorHistory) ? rec.colorHistory : fallback.colorHistory;
  const colorHistory: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawHistory) {
    const norm = normalizeHexColor(entry);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    colorHistory.push(norm);
    if (colorHistory.length >= MAX_COLOR_HISTORY) break;
  }

  return {
    thicknessesMm,
    activeThicknessIndex,
    colors,
    activeColorIndex,
    colorHistory,
  };
}

export function loadInkToolSlotsPref(): InkToolSlotsPref {
  const defaults = cloneDefaults();
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(INK_TOOL_SLOTS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return {
      pen: sanitizeToolConfig('pen', parsed.pen, defaults.pen),
      highlighter: sanitizeToolConfig('highlighter', parsed.highlighter, defaults.highlighter),
    };
  } catch {
    return defaults;
  }
}

export function saveInkToolSlotsPref(pref: InkToolSlotsPref): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(INK_TOOL_SLOTS_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function selectThicknessSlot(
  pref: InkToolSlotsPref,
  tool: InkCustomizableTool,
  index: ThicknessSlotIndex,
): InkToolSlotsPref {
  const current = pref[tool];
  if (current.activeThicknessIndex === index) return pref;
  return {
    ...pref,
    [tool]: {
      ...current,
      activeThicknessIndex: index,
    },
  };
}

export function updateThicknessSlot(
  pref: InkToolSlotsPref,
  tool: InkCustomizableTool,
  index: ThicknessSlotIndex,
  mm: number,
): InkToolSlotsPref {
  const current = pref[tool];
  const nextMm = clampThicknessMm(tool, mm);
  const nextWidths: [number, number, number] = [...current.thicknessesMm] as [number, number, number];
  nextWidths[index] = nextMm;
  return {
    ...pref,
    [tool]: {
      ...current,
      thicknessesMm: nextWidths,
      activeThicknessIndex: index,
    },
  };
}

export function selectColorSlot(
  pref: InkToolSlotsPref,
  tool: InkCustomizableTool,
  index: ColorSlotIndex,
): InkToolSlotsPref {
  const current = pref[tool];
  if (current.activeColorIndex === index) return pref;
  return {
    ...pref,
    [tool]: {
      ...current,
      activeColorIndex: index,
    },
  };
}

export function updateColorSlot(
  pref: InkToolSlotsPref,
  tool: InkCustomizableTool,
  index: ColorSlotIndex,
  rawHex: string,
): InkToolSlotsPref {
  const norm = normalizeHexColor(rawHex);
  if (!norm) return pref;
  const current = pref[tool];
  const nextColors: [string, string, string, string] = [...current.colors] as [
    string,
    string,
    string,
    string,
  ];
  nextColors[index] = norm;
  const nextHistory = [norm, ...current.colorHistory.filter((c) => c !== norm)].slice(
    0,
    MAX_COLOR_HISTORY,
  );
  return {
    ...pref,
    [tool]: {
      ...current,
      colors: nextColors,
      activeColorIndex: index,
      colorHistory: nextHistory,
    },
  };
}
