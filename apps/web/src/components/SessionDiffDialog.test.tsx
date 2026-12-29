import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionDiffResponse } from '@pocketagent/protocol';
import { SessionDiffDialog } from './SessionDiffDialog.js';

const here = dirname(fileURLToPath(import.meta.url));
const stylesCss = readFileSync(resolve(here, '../styles.css'), 'utf8');

describe('SessionDiffDialog', () => {
  it('renders branch, changed files, unified diff lines, untracked notice, and truncation banner', () => {
    const snapshot: SessionDiffResponse = {
      cwd: '/workspace/repo',
      status: '## main...origin/main\n M src/index.ts\n?? notes.txt\n',
      files: [
        {
          path: 'src/index.ts',
          code: ' M',
          status: 'modified',
          staged: false,
          unstaged: true,
          additions: 1,
          deletions: 1,
        },
        {
          path: 'notes.txt',
          code: '??',
          status: 'untracked',
          staged: false,
          unstaged: true,
          additions: null,
          deletions: null,
        },
      ],
      diff: [
        'diff --git a/src/index.ts b/src/index.ts',
        '--- a/src/index.ts',
        '+++ b/src/index.ts',
        '@@ -1,1 +1,1 @@',
        '-export const v = 1;',
        '+export const v = 2;',
      ].join('\n'),
      truncated: true,
    };

    const html = renderToStaticMarkup(
      <SessionDiffDialog sessionId="sess-1" initialData={snapshot} onClose={vi.fn()} />,
    );

    expect(html).toContain('Git Diff');
    expect(html).toContain('main...origin/main');
    expect(html).toContain('/workspace/repo');
    expect(html).toContain('src/index.ts');
    expect(html).toContain('export const v = 1;');
    expect(html).toContain('export const v = 2;');
    expect(html).toContain('Untracked file');
    expect(html).toContain('Diff output was truncated');
    expect(html).toContain('Copy diff');
  });

  it('renders clean working-tree empty state when there are no changes', () => {
    const html = renderToStaticMarkup(
      <SessionDiffDialog
        sessionId="sess-2"
        initialData={{
          cwd: '/workspace/repo',
          status: '## main\n',
          files: [],
          diff: '',
          truncated: false,
        }}
        onClose={vi.fn()}
      />,
    );

    expect(html).toContain('Working tree is clean');
    expect(html).not.toContain('Copy diff');
  });
});

describe('PiP Monitor and Diff button inline-flex alignment', () => {
  it('lays out icon and label on one horizontal line despite `.icon { display: block }`', () => {
    const fleetBtnMatch = /\.fleet-close-finished-btn\s*\{([^}]*)\}/.exec(stylesCss);
    expect(fleetBtnMatch?.[1]).toMatch(/display:\s*inline-flex/);
    expect(fleetBtnMatch?.[1]).toMatch(/align-items:\s*center/);
    expect(fleetBtnMatch?.[1]).toMatch(/white-space:\s*nowrap/);

    const diffChipMatch = /\.agent-strip\s+\.session-diff-chip\s*\{([^}]*)\}/.exec(stylesCss);
    expect(diffChipMatch?.[1]).toMatch(/display:\s*inline-flex/);
    expect(diffChipMatch?.[1]).toMatch(/align-items:\s*center/);
  });
});
