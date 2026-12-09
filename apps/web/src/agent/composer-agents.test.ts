import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '@pocketagent/protocol';
import {
  composerCardLabel,
  isClaudeFamilyAgent,
  partitionComposerAgents,
  pickInitialComposerAgent,
} from './composer-agents.js';

function makeAgent(overrides: Partial<AgentInfo> & { id: string; displayName: string }): AgentInfo {
  return {
    description: '',
    available: true,
    transports: ['structured'],
    defaultTransport: 'structured',
    supportsSkipPermissions: false,
    forcesSkipPermissions: false,
    staticModels: [],
    defaultModel: null,
    defaultEffort: null,
    cachedModels: [],
    lastRefreshAt: null,
    lastRefreshOk: null,
    lastRefreshError: null,
    providerDisclosure: null,
    approvalDisclosure: null,
    setupState: overrides.available === false ? 'not-installed' : 'ready',
    setupDetail: null,
    lastInstallAt: null,
    lastInstallOk: null,
    lastInstallError: null,
    binOverridden: false,
    installedVersion: null,
    latestVersion: null,
    hasUpdate: false,
    resolvedPath: null,
    officialInstall: null,
    otherCopies: [],
    ...overrides,
  };
}

describe('partitionComposerAgents', () => {
  it('orders the three primary coding agents canonically and separates custom Claude providers', () => {
    const agents: AgentInfo[] = [
      makeAgent({ id: 'claude', displayName: 'Claude Code', transports: ['structured', 'terminal'] }),
      makeAgent({
        id: 'custom-claude:omniroute',
        displayName: 'OmniRoute',
        transports: ['structured', 'terminal'],
      }),
      makeAgent({ id: 'agy', displayName: 'Antigravity CLI' }),
      makeAgent({ id: 'opencode', displayName: 'opencode', available: false }),
      makeAgent({ id: 'codex', displayName: 'Codex' }),
      makeAgent({ id: 'pi', displayName: 'pi', available: true }),
      makeAgent({ id: 'shell', displayName: 'Shell', transports: ['terminal'], defaultTransport: 'terminal' }),
    ];

    const result = partitionComposerAgents(agents);

    expect(result.primary.map((a) => a.id)).toEqual(['claude', 'codex', 'agy']);
    expect(result.customClaudeProviders.map((a) => a.id)).toEqual(['custom-claude:omniroute']);
    // Uninstalled `opencode` is hidden; installed `pi` and `shell` remain under secondary.
    expect(result.secondary.map((a) => a.id)).toEqual(['pi', 'shell']);
  });

  it('keeps uninstalled primary agents visible so tapping them can open setup', () => {
    const agents: AgentInfo[] = [
      makeAgent({ id: 'claude', displayName: 'Claude Code', available: false }),
      makeAgent({ id: 'codex', displayName: 'Codex', available: false }),
      makeAgent({ id: 'agy', displayName: 'Antigravity CLI', available: true }),
      makeAgent({ id: 'opencode', displayName: 'opencode', available: false }),
      makeAgent({ id: 'pi', displayName: 'pi', available: false }),
    ];

    const result = partitionComposerAgents(agents);

    expect(result.primary.map((a) => a.id)).toEqual(['claude', 'codex', 'agy']);
    expect(result.secondary).toEqual([]);
  });
});

describe('pickInitialComposerAgent', () => {
  it('prefers the first installed primary coding agent in canonical order', () => {
    const agents = [
      makeAgent({ id: 'claude', displayName: 'Claude Code', available: false }),
      makeAgent({ id: 'agy', displayName: 'Antigravity CLI', available: true }),
      makeAgent({ id: 'codex', displayName: 'Codex', available: true }),
      makeAgent({ id: 'shell', displayName: 'Shell', available: true }),
    ];

    expect(pickInitialComposerAgent(agents)?.id).toBe('codex');
  });

  it('falls back to installed secondary agent before an uninstalled primary', () => {
    const agents = [
      makeAgent({ id: 'claude', displayName: 'Claude Code', available: false }),
      makeAgent({ id: 'codex', displayName: 'Codex', available: false }),
      makeAgent({ id: 'agy', displayName: 'Antigravity CLI', available: false }),
      makeAgent({ id: 'shell', displayName: 'Shell', available: true }),
    ];

    expect(pickInitialComposerAgent(agents)?.id).toBe('shell');
  });

  it('falls back to the first primary when nothing is installed', () => {
    const agents = [
      makeAgent({ id: 'claude', displayName: 'Claude Code', available: false }),
      makeAgent({ id: 'codex', displayName: 'Codex', available: false }),
    ];

    expect(pickInitialComposerAgent(agents)?.id).toBe('claude');
  });
});

describe('helpers', () => {
  it('recognizes claude and custom-claude:* as Claude family', () => {
    expect(isClaudeFamilyAgent('claude')).toBe(true);
    expect(isClaudeFamilyAgent('custom-claude:deepseek')).toBe(true);
    expect(isClaudeFamilyAgent('codex')).toBe(false);
    expect(isClaudeFamilyAgent('agy')).toBe(false);
  });

  it('shortens Antigravity CLI for the 3-up card strip', () => {
    expect(composerCardLabel({ id: 'agy', displayName: 'Antigravity CLI' })).toBe('Antigravity');
    expect(composerCardLabel({ id: 'claude', displayName: 'Claude Code' })).toBe('Claude Code');
    expect(composerCardLabel({ id: 'codex', displayName: 'Codex' })).toBe('Codex');
  });
});
