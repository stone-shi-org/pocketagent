/**
 * PA-201 (ported from IQB IN-83): Client-only Mermaid renderer.
 *
 * `mermaid` touches the DOM at import time, so it is loaded lazily via dynamic
 * `import('mermaid')` on first use (keeping it in its own async chunk) and
 * initialized with `securityLevel: 'strict'` and `htmlLabels: false` so SVG
 * labels survive DOMPurify sanitization without blank `<foreignObject>` boxes.
 */

import type mermaidLib from 'mermaid';

type MermaidApi = typeof mermaidLib;

export type MermaidRenderResult = { svg: string } | { error: string; line?: number };

let mermaidPromise: Promise<MermaidApi> | null = null;

export const MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict',
  theme: 'default',
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  class: { htmlLabels: false },
} as const;

let renderSeq = 0;
/** Mermaid's renderer is not re-entrant (shared config / DOM scratch space): serialize renders. */
let queue: Promise<unknown> = Promise.resolve();

export function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => {
        const mermaid = ((mod as { default?: MermaidApi }).default ?? mod) as MermaidApi;
        mermaid.initialize(MERMAID_CONFIG as Parameters<MermaidApi['initialize']>[0]);
        return mermaid;
      })
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  return mermaidPromise;
}

/** Extracts a human-readable message and 1-based source line from a Mermaid parser/renderer error. */
export function describeMermaidError(err: unknown): { error: string; line?: number } {
  const e = err as {
    message?: unknown;
    str?: unknown;
    hash?: { line?: unknown; loc?: { first_line?: unknown } };
  } | null;
  const raw =
    (typeof e?.message === 'string' && e.message) ||
    (typeof e?.str === 'string' && e.str) ||
    (typeof err === 'string' ? err : '') ||
    'Invalid Mermaid diagram.';
  let line: number | undefined;
  const m = /line\s+(\d+)/i.exec(raw);
  if (m) line = Number(m[1]);
  else if (typeof e?.hash?.loc?.first_line === 'number') line = e.hash.loc.first_line;
  else if (typeof e?.hash?.line === 'number') line = e.hash.line + 1;
  return {
    error: raw.trim().slice(0, 2000),
    ...(line && Number.isFinite(line) ? { line } : {}),
  };
}

function cleanupRenderNodes(id: string): void {
  if (typeof document === 'undefined') return;
  for (const nodeId of [id, `d${id}`, `i${id}`]) {
    const el = document.getElementById(nodeId);
    if (el) el.remove();
  }
}

/** Renders Mermaid source to an SVG string, or returns the parser/renderer error. */
export function renderMermaid(code: string): Promise<MermaidRenderResult> {
  const run = async (): Promise<MermaidRenderResult> => {
    const source = (code || '').trim();
    if (!source) return { error: 'Empty Mermaid diagram.' };
    let mermaid: MermaidApi;
    try {
      mermaid = await loadMermaid();
    } catch (err) {
      return { error: `Could not load the diagram renderer: ${describeMermaidError(err).error}` };
    }
    mermaid.initialize(MERMAID_CONFIG as Parameters<MermaidApi['initialize']>[0]);
    try {
      await mermaid.parse(source);
    } catch (err) {
      return describeMermaidError(err);
    }
    renderSeq += 1;
    const id = `pa-mermaid-${Date.now().toString(36)}-${renderSeq}`;
    try {
      const { svg } = await mermaid.render(id, source);
      return { svg };
    } catch (err) {
      return describeMermaidError(err);
    } finally {
      cleanupRenderNodes(id);
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}
