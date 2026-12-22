import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(WEB_ROOT, '../..');

describe('web bundle splitting & static icon-pack invariants', () => {
  it('loads Iconify collections from static /icon-packs/*.json instead of JS import chunks', () => {
    const src = fs.readFileSync(path.join(WEB_ROOT, 'src/notes/bundled-icons.ts'), 'utf8');
    expect(src).not.toMatch(/import\(\s*['"]@iconify-json\//);
    expect(src).toContain('/icon-packs/${kind}.json');
  });

  it('marks @pocketagent/protocol as sideEffects: false for bundler tree-shaking', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/protocol/package.json'), 'utf8'),
    ) as { sideEffects?: boolean };
    expect(pkg.sideEffects).toBe(false);
  });

  it('keeps heavy route shells lazy-loaded in lazy-pages.ts', () => {
    const lazySrc = fs.readFileSync(path.join(WEB_ROOT, 'src/lazy-pages.ts'), 'utf8');
    for (const name of ['DesktopShell', 'SessionRoute', 'ChatPreviewPage', 'ComposerPage', 'TerminalPage']) {
      expect(lazySrc, name).toContain(`export const ${name} = lazyWithRetry(`);
    }
  });

  it('keeps startup entry bundle lean and excludes xterm/katex/iconify JS from initial preloads when built', () => {
    const distDir = path.join(WEB_ROOT, 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) return;

    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const preloads = [...html.matchAll(/<link\s+rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1] ?? '');
    for (const href of preloads) {
      expect(href).not.toMatch(/\/(xterm|katex|codemirror|mermaid|icons|KnowledgeHubView|VaultStudyPanel)-/);
    }

    const entryMatch = /<script\s+type="module"[^>]*src="\/(assets\/index-[^"]+\.js)"/.exec(html);
    expect(entryMatch?.[1]).toBeTruthy();
    const entrySizeBytes = fs.statSync(path.join(distDir, entryMatch![1]!)).size;
    // Budget guard: entry chunk stays well below 650 kB minified (down from 1,358 kB).
    expect(entrySizeBytes).toBeLessThan(650_000);

    for (const pack of ['lucide.json', 'phosphor.json', 'remix.json', 'simple.json']) {
      const p = path.join(distDir, 'icon-packs', pack);
      expect(fs.existsSync(p), p).toBe(true);
    }
  });
});
