import { describe, expect, it } from 'vitest';
import type { HubNotesSearchHit } from '@pocketagent/protocol';
import { groupHubNoteResultsByHost } from './HubNotesSearch.js';

function hit(overrides: Partial<HubNotesSearchHit>): HubNotesSearchHit {
  return {
    host: 'dev01',
    hostLabel: 'Dev 01',
    vaultId: 'v-1',
    vault: 'Work',
    path: 'Notes.md',
    kind: 'text',
    version: 'abc12345',
    ordinal: 0,
    location: '§Overview',
    snippet: 'Sample snippet',
    score: 0.8,
    matchType: 'keyword',
    deepLink: '/#/h/dev01/notes/v-1/Notes.md',
    ...overrides,
  };
}

describe('groupHubNoteResultsByHost (PA-196)', () => {
  it('groups merged hits by host, ordering host groups by strongest score descending while preserving hit order', () => {
    const results: HubNotesSearchHit[] = [
      hit({ host: 'mac01', hostLabel: 'Mac 01', path: 'Top.md', score: 0.96, deepLink: '/#/h/mac01/notes/v-2/Top.md' }),
      hit({ host: 'dev01', hostLabel: 'Dev 01', path: 'A.md', score: 0.91 }),
      hit({ host: 'mac01', hostLabel: 'Mac 01', path: 'Second.md', score: 0.72, deepLink: '/#/h/mac01/notes/v-2/Second.md' }),
      hit({ host: 'dev01', hostLabel: 'Dev 01', path: 'B.md', score: 0.65 }),
    ];

    const groups = groupHubNoteResultsByHost(results);
    expect(groups.map((g) => ({ host: g.host, label: g.hostLabel, paths: g.hits.map((h) => h.path) }))).toEqual([
      { host: 'mac01', label: 'Mac 01', paths: ['Top.md', 'Second.md'] },
      { host: 'dev01', label: 'Dev 01', paths: ['A.md', 'B.md'] },
    ]);
  });

  it('returns an empty list for empty results', () => {
    expect(groupHubNoteResultsByHost([])).toEqual([]);
  });
});
