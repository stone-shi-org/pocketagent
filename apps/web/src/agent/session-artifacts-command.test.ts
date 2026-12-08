import { describe, expect, it } from 'vitest';
import type { SessionArtifact, SlashCommandInfo } from '@pocketagent/protocol';
import {
  matchSessionArtifact,
  mergeSessionArtifactCommand,
  parseArtifactSlashCommand,
} from './session-artifacts-command.js';

describe('parseArtifactSlashCommand', () => {
  it('matches /artifact and /artifacts with or without a query', () => {
    expect(parseArtifactSlashCommand('/artifact')).toEqual({ query: '' });
    expect(parseArtifactSlashCommand('/artifacts')).toEqual({ query: '' });
    expect(parseArtifactSlashCommand('  /ARTIFACT  ')).toEqual({ query: '' });
    expect(parseArtifactSlashCommand('/artifact choice-a.png')).toEqual({ query: 'choice-a.png' });
    expect(parseArtifactSlashCommand('/artifacts   implementation_plan.md  ')).toEqual({
      query: 'implementation_plan.md',
    });
  });

  it('ignores non-matching commands and ordinary prompts', () => {
    expect(parseArtifactSlashCommand('/artifact-list')).toBeNull();
    expect(parseArtifactSlashCommand('/plan')).toBeNull();
    expect(parseArtifactSlashCommand('show me the /artifact')).toBeNull();
    expect(parseArtifactSlashCommand('')).toBeNull();
  });
});

describe('mergeSessionArtifactCommand', () => {
  const base: SlashCommandInfo[] = [
    { name: 'plan', description: 'Enter plan mode', argumentHint: '', aliases: [] },
  ];

  it('injects /artifact when enabled and omits when disabled', () => {
    expect(mergeSessionArtifactCommand(base, false)).toEqual(base);
    const merged = mergeSessionArtifactCommand(base, true);
    expect(merged[0]?.name).toBe('artifact');
    expect(merged[0]?.aliases).toContain('artifacts');
    expect(merged).toHaveLength(2);
  });

  it('deduplicates when the agent already advertises /artifact', () => {
    const withExisting: SlashCommandInfo[] = [
      { name: 'artifact', description: '', argumentHint: '', aliases: [] },
      ...base,
    ];
    const merged = mergeSessionArtifactCommand(withExisting, true);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.aliases).toContain('artifacts');
    expect(merged[0]?.description).toBeTruthy();
  });
});

describe('matchSessionArtifact', () => {
  const artifacts: SessionArtifact[] = [
    { name: 'implementation_plan.md', size: 1200, modifiedAt: 200, kind: 'markdown', userFacing: true },
    { name: 'choice-a-sticky-bars.png', size: 5000, modifiedAt: 150, kind: 'image' },
    { name: 'scratch/choice-a-sticky-bars.png', size: 5000, modifiedAt: 300, kind: 'image', scratch: true },
    { name: 'scratch/render_mockups.mjs', size: 900, modifiedAt: 100, kind: 'text', scratch: true },
  ];

  it('prefers primary non-scratch artifacts on basename/prefix matches', () => {
    expect(matchSessionArtifact(artifacts, 'choice-a-sticky-bars.png')?.name).toBe(
      'choice-a-sticky-bars.png',
    );
    expect(matchSessionArtifact(artifacts, 'choice-a')?.name).toBe('choice-a-sticky-bars.png');
    expect(matchSessionArtifact(artifacts, 'plan')?.name).toBe('implementation_plan.md');
  });

  it('still finds scratch files when uniquely matched', () => {
    expect(matchSessionArtifact(artifacts, 'render_mockups')?.name).toBe(
      'scratch/render_mockups.mjs',
    );
  });

  it('returns null on empty query or no match', () => {
    expect(matchSessionArtifact(artifacts, '')).toBeNull();
    expect(matchSessionArtifact(artifacts, 'nonexistent')).toBeNull();
  });
});
