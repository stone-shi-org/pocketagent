import { describe, expect, it, vi } from 'vitest';
import { buildMermaidConfig } from './mermaid-render.js';
import {
  DEFAULT_MERMAID_STYLE_PREF,
  isDefaultMermaidStylePref,
  loadMermaidStylePref,
  MERMAID_STYLE_PREF_STORAGE_KEY,
  parseMermaidStylePref,
  saveMermaidStylePref,
  subscribeMermaidStylePref,
} from './mermaid-style-pref.js';

describe('mermaid-style-pref', () => {
  it('defaults to auto (Mermaid v12 defaults) on empty or invalid input', () => {
    expect(parseMermaidStylePref(null)).toEqual(DEFAULT_MERMAID_STYLE_PREF);
    expect(parseMermaidStylePref('')).toEqual(DEFAULT_MERMAID_STYLE_PREF);
    expect(parseMermaidStylePref('bad-json')).toEqual(DEFAULT_MERMAID_STYLE_PREF);
    expect(parseMermaidStylePref('[]')).toEqual(DEFAULT_MERMAID_STYLE_PREF);
    expect(
      parseMermaidStylePref(JSON.stringify({ theme: 'bogus', look: 'weird', layout: 'nope' })),
    ).toEqual(DEFAULT_MERMAID_STYLE_PREF);
    expect(isDefaultMermaidStylePref(DEFAULT_MERMAID_STYLE_PREF)).toBe(true);
  });

  it('parses valid theme, look, and layout overrides', () => {
    const parsed = parseMermaidStylePref(
      JSON.stringify({ theme: 'forest', look: 'handDrawn', layout: 'dagre' }),
    );
    expect(parsed).toEqual({ theme: 'forest', look: 'handDrawn', layout: 'dagre' });
    expect(isDefaultMermaidStylePref(parsed)).toBe(false);
  });

  it('persists to localStorage and notifies subscribers on save', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    try {
      const seen: unknown[] = [];
      const unsub = subscribeMermaidStylePref((pref) => seen.push(pref));
      const saved = saveMermaidStylePref({
        theme: 'redux',
        look: 'neo',
        layout: 'elk',
      });
      unsub();

      expect(saved).toEqual({ theme: 'redux', look: 'neo', layout: 'elk' });
      expect(store.get(MERMAID_STYLE_PREF_STORAGE_KEY)).toBe(
        JSON.stringify({ theme: 'redux', look: 'neo', layout: 'elk' }),
      );
      expect(loadMermaidStylePref()).toEqual(saved);
      expect(seen).toEqual([saved]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('omits theme/look/layout when set to auto so Mermaid v12 per-diagram defaults apply', () => {
    const autoCfg = buildMermaidConfig(DEFAULT_MERMAID_STYLE_PREF);
    expect(autoCfg).toEqual({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      class: { htmlLabels: false },
    });
    expect('theme' in autoCfg).toBe(false);
    expect('look' in autoCfg).toBe(false);
    expect('layout' in autoCfg).toBe(false);

    const customCfg = buildMermaidConfig({
      theme: 'redux-color',
      look: 'handDrawn',
      layout: 'dagre',
    });
    expect(customCfg).toMatchObject({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      theme: 'redux-color',
      look: 'handDrawn',
      layout: 'dagre',
    });
  });
});
