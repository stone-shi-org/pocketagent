import { describe, expect, it } from 'vitest';
import type { AgentInfo, ModelInfo } from '@pocketagent/protocol';
import { resolveResumeModelState } from './resume-model.js';

function makeModel(
  value: string,
  displayName = value,
  opts: Partial<ModelInfo> = {},
): ModelInfo {
  return {
    value,
    displayName,
    description: '',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    ...opts,
  };
}

function makeAgent(partial: Partial<AgentInfo> & { id: string; displayName: string }): AgentInfo {
  return {
    description: '',
    available: true,
    transports: ['structured', 'terminal'],
    defaultTransport: 'structured',
    supportsSkipPermissions: true,
    forcesSkipPermissions: false,
    staticModels: [],
    cachedModels: [],
    defaultModel: null,
    defaultEffort: null,
    providerDisclosure: null,
    approvalDisclosure: null,
    binOverridden: false,
    lastRefreshAt: null,
    lastRefreshOk: null,
    lastRefreshError: null,
    setupState: 'ready',
    setupDetail: null,
    lastInstallAt: null,
    lastInstallOk: null,
    lastInstallError: null,
    installedVersion: null,
    latestVersion: null,
    hasUpdate: false,
    resolvedPath: null,
    officialInstall: false,
    otherCopies: [],
    ...partial,
  };
}

const CLAUDE_MODELS: ModelInfo[] = [
  makeModel('default', 'Default (recommended)', { resolvedModel: 'claude-opus-5-5' }),
  makeModel('opus[1m]', 'Opus 5.5 (1M)', { resolvedModel: 'claude-opus-5-5[1m]' }),
  makeModel('sonnet', 'Sonnet 5.5', { resolvedModel: 'claude-sonnet-5-5' }),
];

const OMNI_MODELS: ModelInfo[] = [
  makeModel('agent-local-medium', 'agent-local-medium'),
  makeModel('agent-light', 'agent-light'),
  makeModel('agent-medium', 'agent-medium'),
];

const NO_EFFORT_CUSTOM_MODELS: ModelInfo[] = [
  makeModel('deepseek-v4-pro', 'deepseek-v4-pro', {
    supportsEffort: false,
    supportedEffortLevels: [],
  }),
];

const CLAUDE_AGENT = makeAgent({
  id: 'claude',
  displayName: 'Claude Code',
  cachedModels: CLAUDE_MODELS,
  defaultModel: 'opus[1m]',
  defaultEffort: 'medium',
});

const OMNI_AGENT = makeAgent({
  id: 'custom-claude:omniroute',
  displayName: 'claude-code-omni',
  staticModels: OMNI_MODELS,
  cachedModels: OMNI_MODELS,
  defaultModel: 'agent-medium',
  defaultEffort: 'high',
});

const DEEPSEEK_AGENT = makeAgent({
  id: 'custom-claude:deepseek',
  displayName: 'Claude Code (DeepSeek)',
  staticModels: NO_EFFORT_CUSTOM_MODELS,
  cachedModels: NO_EFFORT_CUSTOM_MODELS,
  defaultModel: 'deepseek-v4-pro',
});

describe('resolveResumeModelState', () => {
  it('refreshes models and default model when changing from stock claude to custom claude', () => {
    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'claude',
      resumeAgent: 'custom-claude:omniroute',
      resumeModelOverride: null,
      resumeEffortOverride: undefined,
      agents: [CLAUDE_AGENT, OMNI_AGENT],
      transcriptModels: CLAUDE_MODELS,
      transcriptModel: 'claude-opus-5-5[1m]',
      transcriptEffort: 'low',
    });

    expect(state.switchingResumeAgent).toBe(true);
    expect(state.models.map((m) => m.value)).toEqual([
      'agent-local-medium',
      'agent-light',
      'agent-medium',
    ]);
    expect(state.model).toBe('agent-medium');
    expect(state.resumeModelForRequest).toBe('agent-medium');
    expect(state.effort).toBe('high');
    expect(state.resumeEffortForRequest).toBe('high');
  });

  it('refreshes models and never sends the custom claude model id when changing back to stock claude', () => {
    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'custom-claude:omniroute',
      resumeAgent: 'claude',
      resumeModelOverride: null,
      resumeEffortOverride: undefined,
      agents: [CLAUDE_AGENT, OMNI_AGENT],
      transcriptModels: OMNI_MODELS,
      transcriptModel: 'agent-medium',
      transcriptEffort: 'high',
    });

    expect(state.switchingResumeAgent).toBe(true);
    expect(state.models.map((m) => m.value)).toEqual(['default', 'opus[1m]', 'sonnet']);
    expect(state.model).toBe('opus[1m]');
    expect(state.resumeModelForRequest).toBe('opus[1m]');
    expect(state.effort).toBe('medium');
    expect(state.resumeEffortForRequest).toBe('medium');
  });

  it('omits model when switching from custom claude to stock claude with no cached catalog or default', () => {
    const uncachedClaude = makeAgent({
      id: 'claude',
      displayName: 'Claude Code',
      cachedModels: [],
      defaultModel: null,
      defaultEffort: null,
    });

    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'custom-claude:omniroute',
      resumeAgent: 'claude',
      resumeModelOverride: null,
      resumeEffortOverride: undefined,
      agents: [uncachedClaude, OMNI_AGENT],
      transcriptModels: OMNI_MODELS,
      transcriptModel: 'agent-medium',
      transcriptEffort: 'high',
    });

    expect(state.switchingResumeAgent).toBe(true);
    expect(state.models).toEqual([]);
    expect(state.model).toBeNull();
    expect(state.resumeModelForRequest).toBeUndefined();
    expect(state.resumeEffortForRequest).toBeUndefined();
  });

  it('honors a model and effort picked in the prompt bar after switching agent', () => {
    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'claude',
      resumeAgent: 'custom-claude:omniroute',
      resumeModelOverride: 'agent-light',
      resumeEffortOverride: 'low',
      agents: [CLAUDE_AGENT, OMNI_AGENT],
      transcriptModels: CLAUDE_MODELS,
      transcriptModel: 'claude-opus-5-5',
      transcriptEffort: 'high',
    });

    expect(state.model).toBe('agent-light');
    expect(state.resumeModelForRequest).toBe('agent-light');
    expect(state.effort).toBe('low');
    expect(state.resumeEffortForRequest).toBe('low');
  });

  it('drops effort when switching to a custom provider whose model does not support effort', () => {
    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'claude',
      resumeAgent: 'custom-claude:deepseek',
      resumeModelOverride: null,
      resumeEffortOverride: undefined,
      agents: [CLAUDE_AGENT, DEEPSEEK_AGENT],
      transcriptModels: CLAUDE_MODELS,
      transcriptModel: 'claude-opus-5-5',
      transcriptEffort: 'high',
    });

    expect(state.model).toBe('deepseek-v4-pro');
    expect(state.resumeModelForRequest).toBe('deepseek-v4-pro');
    expect(state.effort).toBeNull();
    expect(state.resumeEffortForRequest).toBeUndefined();
  });

  it('allows picking a different model on a stopped session without switching agent', () => {
    const state = resolveResumeModelState({
      alive: false,
      canResume: true,
      sessionAgent: 'custom-claude:omniroute',
      resumeAgent: null,
      resumeModelOverride: 'agent-light',
      resumeEffortOverride: 'off',
      agents: [CLAUDE_AGENT, OMNI_AGENT],
      transcriptModels: OMNI_MODELS,
      transcriptModel: 'agent-medium',
      transcriptEffort: 'high',
    });

    expect(state.switchingResumeAgent).toBe(false);
    expect(state.model).toBe('agent-light');
    expect(state.resumeModelForRequest).toBe('agent-light');
    expect(state.effort).toBe('off');
    expect(state.resumeEffortForRequest).toBe('off');
  });

  it('keeps live transcript model and effort untouched while the session is running', () => {
    const state = resolveResumeModelState({
      alive: true,
      canResume: false,
      sessionAgent: 'claude',
      resumeAgent: 'custom-claude:omniroute',
      resumeModelOverride: 'agent-light',
      resumeEffortOverride: 'low',
      agents: [CLAUDE_AGENT, OMNI_AGENT],
      transcriptModels: CLAUDE_MODELS,
      transcriptModel: 'claude-opus-5-5',
      transcriptEffort: 'high',
    });

    expect(state.switchingResumeAgent).toBe(false);
    expect(state.models).toEqual(CLAUDE_MODELS);
    expect(state.model).toBe('claude-opus-5-5');
    expect(state.effort).toBe('high');
  });
});
