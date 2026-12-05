import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMBED_MODE_CLASS, isEmbedPath, syncEmbedModeClass } from './embed-mode.js';

function createFakeDoc(): {
  doc: Document;
  classes: Set<string>;
} {
  const classes = new Set<string>();
  const classList = {
    toggle(name: string, force?: boolean): boolean {
      const next = force ?? !classes.has(name);
      if (next) classes.add(name);
      else classes.delete(name);
      return next;
    },
  };
  return {
    doc: { documentElement: { classList } } as unknown as Document,
    classes,
  };
}

describe('embed-mode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('matches only exact /embed and /embed/ paths', () => {
    expect(isEmbedPath('/embed')).toBe(true);
    expect(isEmbedPath('/embed/')).toBe(true);
    expect(isEmbedPath('/')).toBe(false);
    expect(isEmbedPath('/embedded')).toBe(false);
    expect(isEmbedPath('/embed/extra')).toBe(false);
    expect(isEmbedPath('')).toBe(false);
  });

  it('reads window.location.pathname when no pathname is passed', () => {
    vi.stubGlobal('window', { location: { pathname: '/embed/' } });
    expect(isEmbedPath()).toBe(true);

    vi.stubGlobal('window', { location: { pathname: '/' } });
    expect(isEmbedPath()).toBe(false);
  });

  it('adds and removes the embed-mode class on documentElement', () => {
    const { doc, classes } = createFakeDoc();

    expect(syncEmbedModeClass(doc, '/embed/')).toBe(true);
    expect(classes.has(EMBED_MODE_CLASS)).toBe(true);

    expect(syncEmbedModeClass(doc, '/')).toBe(false);
    expect(classes.has(EMBED_MODE_CLASS)).toBe(false);
  });

  it('handles a missing document cleanly in non-browser environments', () => {
    expect(syncEmbedModeClass(null, '/embed/')).toBe(true);
    expect(syncEmbedModeClass(null, '/')).toBe(false);
  });
});
