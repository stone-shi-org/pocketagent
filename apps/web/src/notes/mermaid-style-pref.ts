/**
 * Global Mermaid v12 diagram appearance preferences (Theme, Look, Layout)
 * persisted in `localStorage` with live cross-component & cross-tab sync.
 *
 * Defaults to `'auto'` for all three axes so Mermaid v12's per-diagram defaults
 * (`redux-color` theme, `neo` look, and bundled `elk` layout for flowcharts, etc.)
 * apply automatically while still respecting per-diagram frontmatter config.
 */

export type MermaidThemePref =
  | 'auto'
  | 'redux-color'
  | 'redux'
  | 'neo'
  | 'default'
  | 'neutral'
  | 'forest';

export type MermaidLookPref = 'auto' | 'neo' | 'classic' | 'handDrawn';

export type MermaidLayoutPref = 'auto' | 'elk' | 'dagre';

export interface MermaidStylePref {
  theme: MermaidThemePref;
  look: MermaidLookPref;
  layout: MermaidLayoutPref;
}

export interface MermaidOption<T extends string> {
  value: T;
  label: string;
  hint: string;
}

export const MERMAID_LOOK_OPTIONS: readonly MermaidOption<MermaidLookPref>[] = [
  { value: 'auto', label: 'Auto (v12)', hint: 'Per-diagram default (Neo for flowcharts)' },
  { value: 'neo', label: 'Neo', hint: 'Modern softer geometry and clean lines' },
  { value: 'classic', label: 'Classic', hint: 'Traditional sharp Mermaid shapes' },
  { value: 'handDrawn', label: 'Hand-drawn', hint: 'Organic sketch style (RoughJS)' },
];

export const MERMAID_THEME_OPTIONS: readonly MermaidOption<MermaidThemePref>[] = [
  { value: 'auto', label: 'Auto (v12)', hint: 'Per-diagram default (Redux Color for flowcharts)' },
  { value: 'redux-color', label: 'Redux Color', hint: 'Categorical modern palette' },
  { value: 'redux', label: 'Redux', hint: 'Clean monochrome Redux palette' },
  { value: 'neo', label: 'Neo', hint: 'Soft minimal Neo palette' },
  { value: 'default', label: 'Classic', hint: 'Legacy lavender Mermaid palette' },
  { value: 'neutral', label: 'Neutral', hint: 'Print-friendly grayscale palette' },
  { value: 'forest', label: 'Forest', hint: 'Soft green palette' },
];

export const MERMAID_LAYOUT_OPTIONS: readonly MermaidOption<MermaidLayoutPref>[] = [
  { value: 'auto', label: 'Auto (ELK)', hint: 'Per-diagram default (ELK for flowcharts)' },
  { value: 'elk', label: 'ELK', hint: 'Eclipse Layout Kernel (cleaner routing)' },
  { value: 'dagre', label: 'Dagre', hint: 'Legacy classic Mermaid layout engine' },
];

export const DEFAULT_MERMAID_STYLE_PREF: MermaidStylePref = {
  theme: 'auto',
  look: 'auto',
  layout: 'auto',
};

const VALID_THEMES = new Set<string>(MERMAID_THEME_OPTIONS.map((o) => o.value));
const VALID_LOOKS = new Set<string>(MERMAID_LOOK_OPTIONS.map((o) => o.value));
const VALID_LAYOUTS = new Set<string>(MERMAID_LAYOUT_OPTIONS.map((o) => o.value));

export const MERMAID_STYLE_PREF_STORAGE_KEY = 'pocketagent:mermaid-style-pref';

export function isDefaultMermaidStylePref(pref: MermaidStylePref): boolean {
  return pref.theme === 'auto' && pref.look === 'auto' && pref.layout === 'auto';
}

export function parseMermaidStylePref(raw: string | null | undefined): MermaidStylePref {
  if (!raw) return { ...DEFAULT_MERMAID_STYLE_PREF };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_MERMAID_STYLE_PREF };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      theme:
        typeof rec.theme === 'string' && VALID_THEMES.has(rec.theme)
          ? (rec.theme as MermaidThemePref)
          : 'auto',
      look:
        typeof rec.look === 'string' && VALID_LOOKS.has(rec.look)
          ? (rec.look as MermaidLookPref)
          : 'auto',
      layout:
        typeof rec.layout === 'string' && VALID_LAYOUTS.has(rec.layout)
          ? (rec.layout as MermaidLayoutPref)
          : 'auto',
    };
  } catch {
    return { ...DEFAULT_MERMAID_STYLE_PREF };
  }
}

export function serializeMermaidStylePref(pref: MermaidStylePref): string {
  const normalized: MermaidStylePref = {
    theme: VALID_THEMES.has(pref.theme) ? pref.theme : 'auto',
    look: VALID_LOOKS.has(pref.look) ? pref.look : 'auto',
    layout: VALID_LAYOUTS.has(pref.layout) ? pref.layout : 'auto',
  };
  return JSON.stringify(normalized);
}

export function loadMermaidStylePref(): MermaidStylePref {
  try {
    return parseMermaidStylePref(localStorage.getItem(MERMAID_STYLE_PREF_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_MERMAID_STYLE_PREF };
  }
}

type MermaidStyleListener = (pref: MermaidStylePref) => void;
const listeners = new Set<MermaidStyleListener>();

function notifyListeners(pref: MermaidStylePref): void {
  for (const listener of listeners) {
    listener(pref);
  }
}

export function saveMermaidStylePref(pref: MermaidStylePref): MermaidStylePref {
  const normalized = parseMermaidStylePref(serializeMermaidStylePref(pref));
  try {
    localStorage.setItem(MERMAID_STYLE_PREF_STORAGE_KEY, serializeMermaidStylePref(normalized));
  } catch {
    // Ignore quota / private-mode storage errors.
  }
  notifyListeners(normalized);
  return normalized;
}

export function subscribeMermaidStylePref(listener: MermaidStyleListener): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent): void => {
    if (e.key === MERMAID_STYLE_PREF_STORAGE_KEY) {
      listener(parseMermaidStylePref(e.newValue));
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}
