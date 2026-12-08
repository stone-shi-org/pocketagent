import { describe, expect, it } from 'vitest';
import type { SlashCommandInfo } from '@pocketagent/protocol';
import {
  resolveEffectiveSlashCommands,
  STALE_CACHED_NOTICE,
  STALE_OTHER_WORKSPACE_NOTICE,
} from './cached-commands.js';

const CMD_CLEAR: SlashCommandInfo = {
  name: 'clear',
  description: 'Clear history',
  argumentHint: '',
  aliases: [],
  source: 'builtin',
};

const CMD_DEPLOY: SlashCommandInfo = {
  name: 'deploy',
  description: 'Project deploy command',
  argumentHint: '<env>',
  aliases: [],
  source: 'custom',
};

const CMD_LIVE_ONLY: SlashCommandInfo = {
  name: 'fresh',
  description: 'Fresh command from live session',
  argumentHint: '',
  aliases: [],
  source: 'skill',
};

describe('resolveEffectiveSlashCommands (PA-231)', () => {
  it('returns cached commands marked stale for a finished chat (ChatPreviewPane)', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: false,
      sessionAlive: false,
      cached: { commands: [CMD_CLEAR, CMD_DEPLOY], exactCwd: true, updatedAt: 1000 },
    });
    expect(res).toEqual({
      commands: [CMD_CLEAR, CMD_DEPLOY],
      stale: true,
      staleNotice: STALE_CACHED_NOTICE,
    });
  });

  it('notes when cached commands fell back from another workspace', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: false,
      sessionAlive: false,
      cached: { commands: [CMD_CLEAR], exactCwd: false, updatedAt: 1000 },
    });
    expect(res).toEqual({
      commands: [CMD_CLEAR],
      stale: true,
      staleNotice: STALE_OTHER_WORKSPACE_NOTICE,
    });
  });

  it('uses cached commands marked stale while a newly started session has not emitted commands_available yet', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: false,
      sessionAlive: true,
      cached: { commands: [CMD_CLEAR, CMD_DEPLOY], exactCwd: true, updatedAt: 1000 },
    });
    expect(res).toEqual({
      commands: [CMD_CLEAR, CMD_DEPLOY],
      stale: true,
      staleNotice: STALE_CACHED_NOTICE,
    });
  });

  it('replaces cached commands and clears stale once the live session emits commands_available', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [CMD_LIVE_ONLY],
      commandsLive: true,
      sessionAlive: true,
      cached: { commands: [CMD_CLEAR, CMD_DEPLOY], exactCwd: true, updatedAt: 1000 },
    });
    expect(res).toEqual({
      commands: [CMD_LIVE_ONLY],
      stale: false,
    });
  });

  it('respects an authoritative empty commands_available from a live session instead of falling back to cache', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: true,
      sessionAlive: true,
      cached: { commands: [CMD_DEPLOY], exactCwd: true, updatedAt: 1000 },
    });
    expect(res).toEqual({
      commands: [],
      stale: false,
    });
  });

  it('keeps an exited session list marked stale until the user switches resume agent', () => {
    const sameAgent = resolveEffectiveSlashCommands({
      liveCommands: [CMD_LIVE_ONLY],
      commandsLive: true,
      sessionAlive: false,
      switchingResumeAgent: false,
      cached: { commands: [CMD_CLEAR], exactCwd: true, updatedAt: 1000 },
    });
    expect(sameAgent).toEqual({
      commands: [CMD_LIVE_ONLY],
      stale: true,
      staleNotice: STALE_CACHED_NOTICE,
    });

    const otherAgent = resolveEffectiveSlashCommands({
      liveCommands: [CMD_LIVE_ONLY],
      commandsLive: true,
      sessionAlive: false,
      switchingResumeAgent: true,
      cached: { commands: [CMD_CLEAR, CMD_DEPLOY], exactCwd: true, updatedAt: 2000 },
    });
    expect(otherAgent).toEqual({
      commands: [CMD_CLEAR, CMD_DEPLOY],
      stale: true,
      staleNotice: STALE_CACHED_NOTICE,
    });
  });

  it('returns empty non-stale state when neither live nor cached commands exist', () => {
    const res = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: false,
      sessionAlive: false,
      cached: { commands: [], exactCwd: false, updatedAt: null },
    });
    expect(res).toEqual({ commands: [], stale: false });
  });
});
