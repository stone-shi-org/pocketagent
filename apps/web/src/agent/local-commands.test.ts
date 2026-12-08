import { describe, expect, it, vi } from 'vitest';
import type { SessionArtifact, SlashCommandInfo } from '@pocketagent/protocol';
import {
  LocalCommandRegistry,
  createDefaultLocalCommandRegistry,
  type AgentLocalCommandContext,
} from './local-commands.js';

function makeContext(overrides: Partial<AgentLocalCommandContext> = {}): AgentLocalCommandContext {
  return {
    agentId: 'agy',
    sessionAlive: true,
    bootResuming: false,
    hasAttachments: false,
    effectiveCommands: [],
    artifactsSupported: false,
    artifacts: [],
    openArtifacts: vi.fn(),
    sendLocalCommand: vi.fn(() => true),
    notify: vi.fn(),
    ...overrides,
  };
}

describe('PA-232 browser LocalCommandRegistry', () => {
  it('migrates /artifact onto the default registry with identical visibility and intercept behaviour', () => {
    const registry = createDefaultLocalCommandRegistry();
    const baseCommands: SlashCommandInfo[] = [
      { name: 'plan', description: 'Enter plan mode', argumentHint: '', aliases: [], source: 'builtin' },
    ];

    // `/artifact` is disabled for non-agy sessions without artifacts
    const claudeCtx = makeContext({ agentId: 'claude', artifactsSupported: false, artifacts: [] });
    expect(
      registry.mergeCommands(baseCommands, 'claude', claudeCtx).some((c) => c.name === 'artifact'),
    ).toBe(false);
    expect(registry.tryIntercept('/artifact', 'claude', claudeCtx)).toEqual({ handled: false });

    // Enabled for agy sessions even before artifacts are discovered
    const agyCtx = makeContext({ agentId: 'agy', artifactsSupported: false });
    const merged = registry.mergeCommands(baseCommands, 'agy', agyCtx);
    expect(merged.map((c) => c.name)).toEqual(['artifact', 'model', 'mode', 'resume', 'plan']);
    expect(merged[0]).toMatchObject({
      name: 'artifact',
      aliases: ['artifacts'],
      source: 'pocketagent',
    });

    // Intercepts `/artifact` and `/artifacts <query>` without sending a prompt
    const openArtifacts = vi.fn();
    const sendLocalCommand = vi.fn(() => true);
    const runCtx = makeContext({ agentId: 'agy', openArtifacts, sendLocalCommand });

    const r1 = registry.tryIntercept('/artifact', 'agy', runCtx);
    expect(r1).toEqual({ handled: true, accepted: true, command: 'artifact', execution: 'browser' });
    expect(openArtifacts).toHaveBeenCalledWith('');

    const r2 = registry.tryIntercept('  /ARTIFACTS  implementation_plan.md ', 'agy', runCtx);
    expect(r2).toEqual({ handled: true, accepted: true, command: 'artifact', execution: 'browser' });
    expect(openArtifacts).toHaveBeenCalledWith('implementation_plan.md');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    // Non-matching commands fall through untouched
    expect(registry.tryIntercept('/artifact-list', 'agy', runCtx)).toEqual({ handled: false });
    expect(registry.tryIntercept('/plan', 'agy', runCtx)).toEqual({ handled: false });
    expect(registry.tryIntercept('show me /artifact', 'agy', runCtx)).toEqual({ handled: false });

    // Works on stopped/finished sessions without waking the agent
    const stoppedOpen = vi.fn();
    const stoppedCtx = makeContext({
      agentId: 'agy',
      sessionAlive: false,
      openArtifacts: stoppedOpen,
    });
    expect(registry.tryIntercept('/artifact plan.md', 'agy', stoppedCtx)).toEqual({
      handled: true,
      accepted: true,
      command: 'artifact',
      execution: 'browser',
    });
    expect(stoppedOpen).toHaveBeenCalledWith('plan.md');

    // Enabled for non-agy sessions when artifacts exist
    const sampleArtifacts: SessionArtifact[] = [
      { name: 'report.md', size: 100, modifiedAt: 1, kind: 'markdown' },
    ];
    const withArtifactsCtx = makeContext({
      agentId: 'claude',
      artifactsSupported: false,
      artifacts: sampleArtifacts,
      openArtifacts: vi.fn(),
    });
    expect(registry.mergeCommands(baseCommands, 'claude', withArtifactsCtx)[0]?.name).toBe('artifact');
    expect(registry.tryIntercept('/artifact report.md', 'claude', withArtifactsCtx).handled).toBe(true);

    // Ignored when the outgoing prompt carries image/file attachments
    const withAttachCtx = makeContext({ agentId: 'agy', hasAttachments: true });
    expect(registry.tryIntercept('/artifact', 'agy', withAttachCtx)).toEqual({ handled: false });
  });

  it('merges with dedupe so the agent entry wins its slot and applies per-agent terminal-only entries', () => {
    const registry = new LocalCommandRegistry<AgentLocalCommandContext>({
      terminalOnlyByAgent: {
        claude: [
          { name: 'theme', description: 'Switch TUI theme', reason: 'Interactive TUI only' },
          { name: 'model', description: 'Model TUI' },
        ],
      },
    });
    registry.register({
      name: 'model',
      aliases: ['models'],
      description: 'Open PocketAgent model picker',
      agents: ['claude'],
      execution: 'browser',
      run: () => true,
    });

    const agentCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear conversation', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'model', description: 'Choose model', argumentHint: '<name>', aliases: [], source: 'builtin' },
    ];

    const ctx = makeContext({ agentId: 'custom-claude:deepseek' });
    const merged = registry.mergeCommands(agentCommands, 'custom-claude:deepseek', ctx);

    // `model` stayed at index 1 (agent's slot), gained alias + PocketAgent source,
    // and was NOT downgraded to terminal-only; `theme` was appended as terminal-only.
    expect(merged.map((c) => c.name)).toEqual(['clear', 'model', 'theme']);
    expect(merged[1]).toEqual({
      name: 'model',
      description: 'Choose model',
      argumentHint: '<name>',
      aliases: ['models'],
      source: 'pocketagent',
    });
    expect(merged[2]).toEqual({
      name: 'theme',
      description: 'Switch TUI theme',
      argumentHint: '',
      aliases: [],
      source: 'builtin',
      availability: 'terminal-only',
      availabilityReason: 'Interactive TUI only',
    });
  });

  it('routes server-side local commands (registered or server-advertised) over WS local_command and never falls through on stopped sessions', () => {
    const registry = new LocalCommandRegistry<AgentLocalCommandContext>();
    registry.register({
      name: 'agents',
      description: 'List agents',
      agents: ['claude'],
      execution: 'server',
    });

    const sendLocalCommand = vi.fn(() => true);
    const notify = vi.fn();

    // 1. Explicitly registered `execution: 'server'` command
    const liveCtx = makeContext({
      agentId: 'custom-claude:omni',
      sessionAlive: true,
      sendLocalCommand,
      notify,
    });
    const r1 = registry.tryIntercept('/agents --all', 'custom-claude:omni', liveCtx);
    expect(r1).toEqual({ handled: true, accepted: true, command: 'agents', execution: 'server' });
    expect(sendLocalCommand).toHaveBeenCalledWith('agents', '--all');

    // 2. Server-advertised `source: 'pocketagent'` command (without duplicating
    // its definition in `apps/web`) also routes over WS `local_command`
    const serverAdvertised: SlashCommandInfo[] = [
      {
        name: 'status',
        description: 'Session status',
        argumentHint: '',
        aliases: ['st'],
        source: 'pocketagent',
      },
    ];
    const advCtx = makeContext({
      agentId: 'claude',
      sessionAlive: true,
      effectiveCommands: serverAdvertised,
      sendLocalCommand,
      notify,
    });
    const r2 = registry.tryIntercept('/st verbose', 'claude', advCtx);
    expect(r2).toEqual({ handled: true, accepted: true, command: 'status', execution: 'server' });
    expect(sendLocalCommand).toHaveBeenCalledWith('status', 'verbose');

    // 3. On a stopped session, server-side local commands are still intercepted
    // (accepted: false + notice) so they NEVER wake the session or send a user_prompt
    sendLocalCommand.mockClear();
    notify.mockClear();
    const stoppedCtx = makeContext({
      agentId: 'claude',
      sessionAlive: false,
      effectiveCommands: serverAdvertised,
      sendLocalCommand,
      notify,
    });
    const r3 = registry.tryIntercept('/status', 'claude', stoppedCtx);
    expect(r3).toEqual({ handled: true, accepted: false, command: 'status', execution: 'server' });
    expect(sendLocalCommand).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Start or resume the session before running /status.');
  });

  it('registers PA-233 Claude browser and server commands identically for claude and custom-claude:*', () => {
    const registry = createDefaultLocalCommandRegistry();
    const openModePicker = vi.fn(() => true);
    const openResumePicker = vi.fn(() => true);
    const exportTranscript = vi.fn(() => true);
    const requestAddDir = vi.fn(() => true);
    const sendLocalCommand = vi.fn(() => true);
    const notify = vi.fn();

    for (const agentId of ['claude', 'custom-claude:deepseek-1']) {
      openModePicker.mockClear();
      openResumePicker.mockClear();
      exportTranscript.mockClear();
      requestAddDir.mockClear();
      sendLocalCommand.mockClear();

      const ctx = makeContext({
        agentId,
        sessionAlive: true,
        openModePicker,
        openResumePicker,
        exportTranscript,
        requestAddDir,
        sendLocalCommand,
        notify,
      });

      // Bare /permissions opens PocketAgent's mode picker; with args dispatches local_command
      expect(registry.tryIntercept('/permissions', agentId, ctx)).toEqual({
        handled: true,
        accepted: true,
        command: 'permissions',
        execution: 'browser',
      });
      expect(openModePicker).toHaveBeenCalledTimes(1);
      expect(sendLocalCommand).not.toHaveBeenCalled();

      expect(registry.tryIntercept('/permissions plan', agentId, ctx)).toEqual({
        handled: true,
        accepted: true,
        command: 'permissions',
        execution: 'browser',
      });
      expect(sendLocalCommand).toHaveBeenCalledWith('permissions', 'plan');

      // /resume and /export open PocketAgent UI even on stopped sessions
      const stoppedCtx = { ...ctx, sessionAlive: false };
      expect(registry.tryIntercept('/resume auth', agentId, stoppedCtx)).toMatchObject({
        handled: true,
        accepted: true,
        command: 'resume',
      });
      expect(openResumePicker).toHaveBeenCalledWith('auth');

      expect(registry.tryIntercept('/export report.md', agentId, stoppedCtx)).toMatchObject({
        handled: true,
        accepted: true,
        command: 'export',
      });
      expect(exportTranscript).toHaveBeenCalledWith('report.md');

      // /add-dir delegates to requestAddDir when given a directory, and to server when bare
      expect(registry.tryIntercept('/add-dir ../other', agentId, ctx)).toMatchObject({
        handled: true,
        accepted: true,
        command: 'add-dir',
      });
      expect(requestAddDir).toHaveBeenCalledWith('../other');

      sendLocalCommand.mockClear();
      expect(registry.tryIntercept('/add-dir', agentId, ctx)).toMatchObject({
        handled: true,
        accepted: true,
        command: 'add-dir',
      });
      expect(sendLocalCommand).toHaveBeenCalledWith('add-dir', '');

      // Server-backed commands route over WS local_command
      for (const [input, expectedName, expectedArgs] of [
        ['/status', 'status', ''],
        ['/agents explore', 'agents', 'explore'],
        ['/mcp reconnect jira', 'mcp', 'reconnect jira'],
        ['/tasks', 'tasks', ''],
        ['/bashes stop 1', 'tasks', 'stop 1'],
        ['/cost', 'cost', ''],
        ['/help mcp', 'help', 'mcp'],
        ['/reload-skills', 'reload-skills', ''],
        ['/reload-plugins', 'reload-plugins', ''],
      ] as const) {
        sendLocalCommand.mockClear();
        expect(registry.tryIntercept(input, agentId, ctx)).toEqual({
          handled: true,
          accepted: true,
          command: expectedName,
          execution: 'server',
        });
        expect(sendLocalCommand).toHaveBeenCalledWith(expectedName, expectedArgs);
      }

      // Merged list includes terminal-only entries like /theme, /vim, /ide, /terminal-setup
      const merged = registry.mergeCommands([], agentId, ctx);
      for (const termOnly of ['theme', 'vim', 'ide', 'terminal-setup']) {
        expect(merged.find((c) => c.name === termOnly)).toMatchObject({
          name: termOnly,
          availability: 'terminal-only',
        });
      }
    }
  });

  it('registers PA-234 Codex browser session actions (/new, /resume, /fork, /mention, /export) and terminal-only entries', () => {
    const registry = createDefaultLocalCommandRegistry();
    const startNewSession = vi.fn(() => true);
    const openResumePicker = vi.fn(() => true);
    const forkCurrentSession = vi.fn(() => true);
    const openMentionPicker = vi.fn(() => false);
    const exportTranscript = vi.fn(() => true);
    const sendLocalCommand = vi.fn(() => true);

    const ctx = makeContext({
      agentId: 'codex',
      sessionAlive: true,
      startNewSession,
      openResumePicker,
      forkCurrentSession,
      openMentionPicker,
      exportTranscript,
      sendLocalCommand,
    });

    const stoppedCtx = { ...ctx, sessionAlive: false };

    // /new, /resume, /fork, /export work even on stopped Codex sessions
    expect(registry.tryIntercept('/new refactor', 'codex', stoppedCtx)).toMatchObject({
      handled: true,
      accepted: true,
      command: 'new',
      execution: 'browser',
    });
    expect(startNewSession).toHaveBeenCalledWith('refactor');

    expect(registry.tryIntercept('/resume auth', 'codex', stoppedCtx)).toMatchObject({
      handled: true,
      accepted: true,
      command: 'resume',
      execution: 'browser',
    });
    expect(openResumePicker).toHaveBeenCalledWith('auth');

    expect(registry.tryIntercept('/fork experiment', 'codex', stoppedCtx)).toMatchObject({
      handled: true,
      accepted: true,
      command: 'fork',
      execution: 'browser',
    });
    expect(forkCurrentSession).toHaveBeenCalledWith('experiment');

    expect(registry.tryIntercept('/export codex-chat.md', 'codex', stoppedCtx)).toMatchObject({
      handled: true,
      accepted: true,
      command: 'export',
      execution: 'browser',
    });
    expect(exportTranscript).toHaveBeenCalledWith('codex-chat.md');

    // /mention delegates to the @ file picker and returns accepted: false so PromptBox keeps `@query`
    expect(registry.tryIntercept('/mention src/app', 'codex', ctx)).toEqual({
      handled: true,
      accepted: false,
      command: 'mention',
      execution: 'browser',
    });
    expect(openMentionPicker).toHaveBeenCalledWith('src/app');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    // Codex browser local commands must not leak to Claude or agy
    expect(registry.tryIntercept('/new', 'claude', makeContext({ agentId: 'claude', startNewSession }))).toEqual({
      handled: false,
    });
    expect(registry.tryIntercept('/fork', 'agy', makeContext({ agentId: 'agy', forkCurrentSession }))).toEqual({
      handled: false,
    });

    // Merged list carries PocketAgent actions and terminal-only entries (/vim, /theme, /exit, ...)
    const merged = registry.mergeCommands([], 'codex', ctx);
    for (const localName of ['new', 'resume', 'fork', 'mention', 'export']) {
      expect(merged.find((c) => c.name === localName)).toMatchObject({
        name: localName,
        source: 'pocketagent',
      });
    }
    for (const termOnly of ['vim', 'theme', 'keymap', 'statusline', 'exit']) {
      expect(merged.find((c) => c.name === termOnly)).toMatchObject({
        name: termOnly,
        availability: 'terminal-only',
      });
    }
  });

  it('registers PA-235 OpenCode built-in local commands (/init, /compact, /undo, /redo, /share, /models, /sessions, /help) and terminal-only entries', () => {
    const registry = createDefaultLocalCommandRegistry();
    const openModelPicker = vi.fn(() => true);
    const openResumePicker = vi.fn(() => true);
    const requestShareSession = vi.fn(() => true);
    const sendLocalCommand = vi.fn(() => true);
    const notify = vi.fn();

    const ctx = makeContext({
      agentId: 'opencode',
      sessionAlive: true,
      openModelPicker,
      openResumePicker,
      requestShareSession,
      sendLocalCommand,
      notify,
    });

    // Browser UI commands: /models, /sessions (and aliases), /share disclosure dialog
    expect(registry.tryIntercept('/models deepseek', 'opencode', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'models',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('deepseek');

    expect(registry.tryIntercept('/model', 'opencode', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'models',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('');

    expect(registry.tryIntercept('/sessions refactor', 'opencode', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: true,
      command: 'sessions',
      execution: 'browser',
    });
    expect(openResumePicker).toHaveBeenCalledWith('refactor');

    expect(registry.tryIntercept('/share', 'opencode', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'share',
      execution: 'browser',
    });
    expect(requestShareSession).toHaveBeenCalledTimes(1);
    expect(sendLocalCommand).not.toHaveBeenCalled();

    // Server-backed commands route directly over WS local_command
    for (const [input, expectedName, expectedArgs] of [
      ['/init focus on tests', 'init', 'focus on tests'],
      ['/compact', 'compact', ''],
      ['/summarize', 'compact', ''],
      ['/undo', 'undo', ''],
      ['/redo', 'redo', ''],
      ['/help undo', 'help', 'undo'],
    ] as const) {
      sendLocalCommand.mockClear();
      expect(registry.tryIntercept(input, 'opencode', ctx)).toEqual({
        handled: true,
        accepted: true,
        command: expectedName,
        execution: 'server',
      });
      expect(sendLocalCommand).toHaveBeenCalledWith(expectedName, expectedArgs);
    }

    // On a stopped session, /undo is still intercepted (never wakes session or sends text to model)
    sendLocalCommand.mockClear();
    notify.mockClear();
    expect(registry.tryIntercept('/undo', 'opencode', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: false,
      command: 'undo',
      execution: 'server',
    });
    expect(sendLocalCommand).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Start or resume the session before running /undo.');

    // Custom opencode command (/review) is NOT intercepted and passes through to the agent
    expect(registry.tryIntercept('/review main', 'opencode', ctx)).toEqual({ handled: false });

    // OpenCode commands do not leak to Claude or Codex
    expect(registry.tryIntercept('/undo', 'claude', makeContext({ agentId: 'claude' }))).toEqual({
      handled: false,
    });

    // Merged list carries built-ins, deduplicates /init, keeps /review, and appends terminal-only entries
    const merged = registry.mergeCommands(
      [
        { name: 'init', description: 'guided AGENTS.md setup', argumentHint: '', aliases: [], source: 'custom' },
        { name: 'review', description: 'review changes', argumentHint: '', aliases: [], source: 'custom' },
      ],
      'opencode',
      ctx,
    );
    expect(merged.filter((c) => c.name === 'init')).toHaveLength(1);
    expect(merged.find((c) => c.name === 'init')?.source).toBe('pocketagent');
    expect(merged.find((c) => c.name === 'review')?.source).toBe('custom');
    for (const builtin of ['compact', 'undo', 'redo', 'share', 'models', 'sessions', 'help']) {
      expect(merged.find((c) => c.name === builtin)).toMatchObject({
        name: builtin,
        source: 'pocketagent',
      });
    }
    for (const termOnly of ['themes', 'editor', 'connect', 'details', 'exit']) {
      expect(merged.find((c) => c.name === termOnly)).toMatchObject({
        name: termOnly,
        availability: 'terminal-only',
      });
    }
  });

  it('registers PA-236 pi RPC-backed local commands (/model, /thinking, /compact, /new, /session, /stats, /export, /copy) and terminal-only entries', () => {
    const registry = createDefaultLocalCommandRegistry();
    const openModelPicker = vi.fn(() => true);
    const startNewSession = vi.fn(() => true);
    const exportPiHtml = vi.fn(() => true);
    const copyLastReply = vi.fn(() => true);
    const sendLocalCommand = vi.fn(() => true);
    const notify = vi.fn();

    const ctx = makeContext({
      agentId: 'pi',
      sessionAlive: true,
      openModelPicker,
      startNewSession,
      exportPiHtml,
      copyLastReply,
      sendLocalCommand,
      notify,
    });

    // Browser UI commands: /model (/models), /new, /export, /copy
    expect(registry.tryIntercept('/model sonnet', 'pi', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'model',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('sonnet');

    expect(registry.tryIntercept('/models', 'pi', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'model',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('');

    expect(registry.tryIntercept('/new refactor', 'pi', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: true,
      command: 'new',
      execution: 'browser',
    });
    expect(startNewSession).toHaveBeenCalledWith('refactor');

    expect(registry.tryIntercept('/export report', 'pi', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'export',
      execution: 'browser',
    });
    expect(exportPiHtml).toHaveBeenCalledWith('report');

    expect(registry.tryIntercept('/copy', 'pi', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: true,
      command: 'copy',
      execution: 'browser',
    });
    expect(copyLastReply).toHaveBeenCalledTimes(1);

    // Server-backed RPC commands route directly over WS local_command
    for (const [input, expectedName, expectedArgs] of [
      ['/thinking high', 'thinking', 'high'],
      ['/thinking', 'thinking', ''],
      ['/compact focus on api', 'compact', 'focus on api'],
      ['/session', 'session', ''],
      ['/stats', 'stats', ''],
    ] as const) {
      sendLocalCommand.mockClear();
      expect(registry.tryIntercept(input, 'pi', ctx)).toEqual({
        handled: true,
        accepted: true,
        command: expectedName,
        execution: 'server',
      });
      expect(sendLocalCommand).toHaveBeenCalledWith(expectedName, expectedArgs);
    }

    // Stopped pi session blocks live-only commands without waking or sending plain text
    sendLocalCommand.mockClear();
    notify.mockClear();
    expect(registry.tryIntercept('/export', 'pi', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: false,
      command: 'export',
      execution: 'browser',
    });
    expect(notify).toHaveBeenCalledWith('Start or resume the session before running /export.');

    // Typing terminal-only commands (/settings, /hotkeys, /theme) is blocked and never sent as chat text
    for (const termCmd of ['/settings', '/hotkeys', '/theme']) {
      notify.mockClear();
      sendLocalCommand.mockClear();
      const res = registry.tryIntercept(termCmd, 'pi', ctx);
      expect(res).toMatchObject({
        handled: true,
        accepted: false,
        execution: 'browser',
      });
      expect(notify).toHaveBeenCalled();
      expect(sendLocalCommand).not.toHaveBeenCalled();
    }

    // Extension/skill commands from pi's `get_commands` (/llama, /mcp, /skill:foo) pass through
    expect(registry.tryIntercept('/llama list', 'pi', ctx)).toEqual({ handled: false });
    expect(registry.tryIntercept('/mcp status', 'pi', ctx)).toEqual({ handled: false });
    expect(registry.tryIntercept('/skill:brave-search test', 'pi', ctx)).toEqual({ handled: false });

    // pi commands do not leak to other agents
    expect(registry.tryIntercept('/thinking high', 'claude', makeContext({ agentId: 'claude' }))).toEqual({
      handled: false,
    });

    // Merged list exposes all RPC-backed built-ins, preserves extension commands, and appends terminal-only entries
    const merged = registry.mergeCommands(
      [
        { name: 'llama', description: 'Manage llama.cpp router models', argumentHint: '', aliases: [], source: 'plugin' },
        { name: 'mcp', description: 'Manage MCP servers', argumentHint: '', aliases: [], source: 'plugin' },
      ],
      'pi',
      ctx,
    );
    for (const builtin of ['model', 'thinking', 'compact', 'new', 'session', 'stats', 'export', 'copy']) {
      expect(merged.find((c) => c.name === builtin)).toMatchObject({
        name: builtin,
        source: 'pocketagent',
      });
    }
    expect(merged.find((c) => c.name === 'llama')?.source).toBe('plugin');
    expect(merged.find((c) => c.name === 'mcp')?.source).toBe('plugin');
    for (const termOnly of ['settings', 'hotkeys', 'theme']) {
      expect(merged.find((c) => c.name === termOnly)).toMatchObject({
        name: termOnly,
        availability: 'terminal-only',
      });
    }
  });

  it('registers PA-237 agy PocketAgent-handled commands (/model, /mode, /resume, /artifact) alongside ACP entries', () => {
    const registry = createDefaultLocalCommandRegistry();
    const openModelPicker = vi.fn(() => true);
    const openModePicker = vi.fn((query?: string) => !query || query === 'plan');
    const openResumePicker = vi.fn(() => true);
    const openArtifacts = vi.fn();
    const sendLocalCommand = vi.fn(() => true);
    const notify = vi.fn();

    const ctx = makeContext({
      agentId: 'agy',
      sessionAlive: true,
      artifactsSupported: false,
      artifacts: [],
      openModelPicker,
      openModePicker,
      openResumePicker,
      openArtifacts,
      sendLocalCommand,
      notify,
    });

    const acpCommands: SlashCommandInfo[] = [
      { name: 'goal', description: 'Run until finished', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'compact', description: 'Compact conversation', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'schedule', description: 'Schedule a task', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'browser', description: 'Browser subagent', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'plan', description: 'Plan before editing', argumentHint: '', aliases: [], source: 'builtin' },
    ];

    // Merged list contains all ACP commands plus /model, /mode, /resume, /artifact with source 'pocketagent'
    const merged = registry.mergeCommands(acpCommands, 'agy', ctx);
    for (const localName of ['model', 'mode', 'resume', 'artifact']) {
      expect(merged.filter((c) => c.name === localName)).toHaveLength(1);
      expect(merged.find((c) => c.name === localName)).toMatchObject({
        name: localName,
        source: 'pocketagent',
      });
    }
    for (const acpCmd of acpCommands) {
      expect(merged.find((c) => c.name === acpCmd.name)).toMatchObject({
        name: acpCmd.name,
        source: 'builtin',
      });
    }
    // No terminal-only commands are currently declared for agy
    expect(registry.getTerminalOnly('agy')).toEqual([]);
    expect(merged.some((c) => c.availability === 'terminal-only')).toBe(false);

    // Name collision: agy's own ACP entry wins its slot and metadata (no duplicate row)
    const collidingAcp: SlashCommandInfo[] = [
      { name: 'goal', description: 'Run until finished', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'model', description: 'ACP model selector', argumentHint: '<model-id>', aliases: [], source: 'builtin' },
      { name: 'plan', description: 'Plan before editing', argumentHint: '', aliases: [], source: 'builtin' },
    ];
    const mergedColliding = registry.mergeCommands(collidingAcp, 'agy', ctx);
    expect(mergedColliding.filter((c) => c.name === 'model')).toHaveLength(1);
    const goalIdx = mergedColliding.findIndex((c) => c.name === 'goal');
    const modelIdx = mergedColliding.findIndex((c) => c.name === 'model');
    const planIdx = mergedColliding.findIndex((c) => c.name === 'plan');
    expect(modelIdx).toBeGreaterThan(goalIdx);
    expect(modelIdx).toBeLessThan(planIdx);
    expect(mergedColliding[modelIdx]).toMatchObject({
      name: 'model',
      description: 'ACP model selector',
      argumentHint: '<model-id>',
      source: 'pocketagent',
    });

    // Idempotent when applied on top of server-augmented commands (zero duplicates)
    const mergedTwice = registry.mergeCommands(merged, 'agy', ctx);
    expect(mergedTwice).toEqual(merged);

    // Picking/sending /model opens the model picker and never sends text to the agent
    expect(registry.tryIntercept('/model', 'agy', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'model',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    openModelPicker.mockClear();
    expect(registry.tryIntercept('/model gemini-flash-next', 'agy', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'model',
      execution: 'browser',
    });
    expect(openModelPicker).toHaveBeenCalledWith('gemini-flash-next');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    // /mode opens mode picker when bare or exact match, and falls back to server local_command otherwise
    expect(registry.tryIntercept('/mode', 'agy', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'mode',
      execution: 'browser',
    });
    expect(openModePicker).toHaveBeenCalledWith('');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    openModePicker.mockClear();
    expect(registry.tryIntercept('/mode plan', 'agy', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'mode',
      execution: 'browser',
    });
    expect(openModePicker).toHaveBeenCalledWith('plan');
    expect(sendLocalCommand).not.toHaveBeenCalled();

    openModePicker.mockClear();
    expect(registry.tryIntercept('/mode status', 'agy', ctx)).toEqual({
      handled: true,
      accepted: true,
      command: 'mode',
      execution: 'browser',
    });
    expect(openModePicker).toHaveBeenCalledWith('status');
    expect(sendLocalCommand).toHaveBeenCalledWith('mode', 'status');

    // /resume and /artifact work even on stopped agy sessions without waking the process
    sendLocalCommand.mockClear();
    expect(registry.tryIntercept('/resume auth', 'agy', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: true,
      command: 'resume',
      execution: 'browser',
    });
    expect(openResumePicker).toHaveBeenCalledWith('auth');

    expect(registry.tryIntercept('/artifact plan.md', 'agy', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: true,
      command: 'artifact',
      execution: 'browser',
    });
    expect(openArtifacts).toHaveBeenCalledWith('plan.md');

    // Live-only /model and /mode are blocked on stopped sessions (never sent as plain text)
    notify.mockClear();
    expect(registry.tryIntercept('/model', 'agy', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: false,
      command: 'model',
      execution: 'browser',
    });
    expect(notify).toHaveBeenCalledWith('Start or resume the session before running /model.');

    notify.mockClear();
    expect(registry.tryIntercept('/mode', 'agy', { ...ctx, sessionAlive: false })).toEqual({
      handled: true,
      accepted: false,
      command: 'mode',
      execution: 'browser',
    });
    expect(notify).toHaveBeenCalledWith('Start or resume the session before running /mode.');

    // ACP commands pass through untouched
    expect(registry.tryIntercept('/goal finish tests', 'agy', ctx)).toEqual({ handled: false });
    expect(registry.tryIntercept('/compact', 'agy', ctx)).toEqual({ handled: false });
    expect(registry.tryIntercept('/plan refactor', 'agy', ctx)).toEqual({ handled: false });

    // agy-specific /mode does not leak to other agents
    expect(registry.tryIntercept('/mode plan', 'claude', makeContext({ agentId: 'claude' }))).toEqual({
      handled: false,
    });
    expect(registry.tryIntercept('/mode plan', 'pi', makeContext({ agentId: 'pi' }))).toEqual({
      handled: false,
    });
  });
});
