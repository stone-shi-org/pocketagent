import { PI_LOCAL_SLASH_COMMAND_DESCRIPTORS } from '@pocketagent/protocol';
import { PI_THINKING_LEVELS, PiSession, type PiSessionStats } from './pi-session.js';
import type {
  LocalCommandSessionTarget,
  ServerLocalCommandContext,
  ServerLocalCommandDefinition,
  ServerLocalCommandResult,
} from './local-commands.js';
import type { StructuredLikeSession } from './manager.js';

function descriptorFor(name: string) {
  const found = PI_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing PI_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

function asPiSession(
  session: StructuredLikeSession | LocalCommandSessionTarget,
): PiSession | null {
  return session instanceof PiSession ? session : null;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatStatsLines(stats: PiSessionStats): string[] {
  const lines: string[] = [
    `- Messages: ${stats.totalMessages} (${stats.userMessages} user, ${stats.assistantMessages} assistant, ${stats.toolCalls} tool calls)`,
    `- Tokens: ${stats.tokens.total.toLocaleString()} total (${stats.tokens.input.toLocaleString()} in, ${stats.tokens.output.toLocaleString()} out, ${stats.tokens.cacheRead.toLocaleString()} cache read, ${stats.tokens.cacheWrite.toLocaleString()} cache write)`,
  ];
  if (stats.contextUsage) {
    const used =
      stats.contextUsage.tokens !== null
        ? stats.contextUsage.tokens.toLocaleString()
        : '—';
    const pct =
      stats.contextUsage.percent !== null
        ? ` (${stats.contextUsage.percent.toFixed(1)}%)`
        : '';
    lines.push(
      `- Context window: ${used} / ${stats.contextUsage.contextWindow.toLocaleString()} tokens${pct}`,
    );
  }
  lines.push(`- Cost: $${stats.cost.toFixed(4)}`);
  return lines;
}

async function handleModel(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Model switching is only supported on live pi structured sessions.',
    };
  }
  const arg = ctx.args.trim();
  if (arg) {
    const exact = session.availableModels.find(
      (m) =>
        m.value.toLowerCase() === arg.toLowerCase() ||
        m.displayName.toLowerCase() === arg.toLowerCase(),
    );
    const target = exact?.value ?? (arg.includes('/') ? arg : null);
    if (target) {
      const result = await session.setModelWithResult(target);
      if (!result.ok) {
        return { kind: 'notice', level: 'warn', text: `/model failed: ${result.error}` };
      }
      return { kind: 'command_output', text: `Switched pi model to \`${result.model}\`.` };
    }
  }

  const models = session.availableModels;
  const current = session.currentModel;
  if (models.length === 0) {
    return {
      kind: 'command_output',
      text: current
        ? `Active model: \`${current}\`. Run \`/model <provider/model>\` or use PocketAgent’s model picker.`
        : 'No models available from pi yet. Run `/model <provider/model>` or use PocketAgent’s model picker.',
    };
  }
  const filtered = arg
    ? models.filter(
        (m) =>
          m.value.toLowerCase().includes(arg.toLowerCase()) ||
          m.displayName.toLowerCase().includes(arg.toLowerCase()),
      )
    : models;
  const shown = filtered.slice(0, 20);
  const lines = [
    `### Available pi Models (${filtered.length})`,
    ...(current ? [`- Active model: \`${current}\``] : []),
    ...shown.map((m) => {
      const marker = m.value === current ? ' *(active)*' : '';
      return `- \`${m.value}\` (${m.displayName})${marker}`;
    }),
    ...(filtered.length > shown.length ? [`- … and ${filtered.length - shown.length} more`] : []),
    '',
    'Run `/model <provider/model>` or use PocketAgent’s model picker in the web UI.',
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleThinking(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Thinking level control is only supported on live pi structured sessions.',
    };
  }
  const arg = ctx.args.trim();
  if (!arg) {
    const [stateRes, levels] = await Promise.all([
      session.getState(),
      session.getAvailableThinkingLevels(),
    ]);
    const current =
      (stateRes.ok ? stateRes.state.thinkingLevel : null) ??
      session.currentThinkingLevel ??
      'unknown';
    const available = levels ?? [...PI_THINKING_LEVELS];
    const lines = [
      `Current thinking level: \`${current}\``,
      `Available levels: ${available.map((l) => `\`${l}\``).join(', ')}`,
      'Run `/thinking <level>` to switch.',
    ];
    return { kind: 'command_output', text: lines.join('\n') };
  }

  const result = await session.setThinkingLevel(arg);
  if (!result.ok) {
    return { kind: 'notice', level: 'warn', text: `/thinking failed: ${result.error}` };
  }
  if (result.clamped) {
    return {
      kind: 'command_output',
      text: `Requested \`${result.requested}\`; pi clamped thinking level to \`${result.level}\` for the active model.`,
    };
  }
  return { kind: 'command_output', text: `Thinking level set to \`${result.level}\`.` };
}

async function handleCompact(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Session compaction is only supported on live pi structured sessions.',
    };
  }
  const result = await session.compactSession(ctx.args);
  if (!result.ok) {
    return { kind: 'notice', level: 'error', text: `/compact failed: ${result.error}` };
  }
  const lines = ['Compacted pi session context.'];
  if (result.tokensBefore !== null && result.estimatedTokensAfter !== null) {
    lines.push(
      `- Tokens: ${result.tokensBefore.toLocaleString()} → ~${result.estimatedTokensAfter.toLocaleString()}`,
    );
  } else if (result.tokensBefore !== null) {
    lines.push(`- Tokens before compaction: ${result.tokensBefore.toLocaleString()}`);
  }
  if (result.summary) {
    const preview =
      result.summary.length > 600 ? `${result.summary.slice(0, 600)}…` : result.summary;
    lines.push('', preview);
  }
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleNew(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Use PocketAgent in the web UI (or `POST /api/sessions`) to start a new pi session in this workspace.',
    };
  }
  const result = await session.newSession();
  if (!result.ok) {
    return {
      kind: 'notice',
      level: result.cancelled ? 'info' : 'error',
      text: result.cancelled ? result.error : `/new failed: ${result.error}`,
    };
  }
  return {
    kind: 'command_output',
    text: `Started a new pi session (\`${result.sessionId}\`).`,
  };
}

async function handleSession(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Session inspection is only supported on live pi structured sessions.',
    };
  }
  const [stateRes, statsRes] = await Promise.all([
    session.getState(),
    session.getSessionStats(),
  ]);
  if (!stateRes.ok && !statsRes.ok) {
    return { kind: 'notice', level: 'error', text: `/session failed: ${stateRes.error}` };
  }

  const lines: string[] = ['### pi Session'];
  if (stateRes.ok) {
    const s = stateRes.state;
    const modelLabel =
      s.model && s.modelDisplayName && s.modelDisplayName !== s.model
        ? `\`${s.model}\` (${s.modelDisplayName})`
        : s.model
          ? `\`${s.model}\``
          : 'none';
    lines.push(`- Session ID: \`${s.sessionId ?? session.agentSessionId ?? session.id}\``);
    if (s.sessionName) lines.push(`- Name: ${s.sessionName}`);
    lines.push(`- Model: ${modelLabel}`);
    lines.push(`- Thinking level: \`${s.thinkingLevel ?? 'off'}\``);
    if (s.autoCompactionEnabled !== null) {
      lines.push(`- Auto-compaction: ${s.autoCompactionEnabled ? 'enabled' : 'disabled'}`);
    }
    const statusParts: string[] = [];
    if (s.isStreaming) statusParts.push('streaming');
    if (s.isCompacting) statusParts.push('compacting');
    if (s.pendingMessageCount && s.pendingMessageCount > 0) {
      statusParts.push(`${s.pendingMessageCount} queued`);
    }
    lines.push(`- State: ${statusParts.length > 0 ? statusParts.join(', ') : 'idle'}`);
  }
  if (statsRes.ok) {
    lines.push(...formatStatsLines(statsRes.stats));
  }
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleStats(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Session statistics are only supported on live pi structured sessions.',
    };
  }
  const statsRes = await session.getSessionStats();
  if (!statsRes.ok) {
    return { kind: 'notice', level: 'error', text: `/stats failed: ${statsRes.error}` };
  }
  const lines = [
    '### pi Session Stats',
    `- Session ID: \`${statsRes.stats.sessionId ?? session.agentSessionId ?? session.id}\``,
    ...formatStatsLines(statsRes.stats),
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleExport(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'HTML export is only supported on live pi structured sessions.',
    };
  }
  const result = await session.exportHtml(ctx.args);
  if (!result.ok) {
    return { kind: 'notice', level: 'error', text: `/export failed: ${result.error}` };
  }
  const downloadPath = `/api/sessions/${encodeURIComponent(session.id)}/attachments/file?name=${encodeURIComponent(result.filename)}&download=1`;
  return {
    kind: 'command_output',
    text: `Exported HTML transcript to \`${result.relPath}\` (${formatByteSize(result.size)}).\nDownload: ${downloadPath}`,
  };
}

async function handleCopy(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asPiSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Use /copy in the PocketAgent web UI to copy the last assistant reply to your clipboard.',
    };
  }
  const result = await session.getLastAssistantText();
  if (!result.ok) {
    return { kind: 'notice', level: 'error', text: `/copy failed: ${result.error}` };
  }
  if (!result.text) {
    return { kind: 'command_output', text: 'No assistant reply available to copy yet.' };
  }
  return { kind: 'command_output', text: result.text };
}

/**
 * PA-236: pi server-side local slash commands mapped onto pi's RPC methods.
 *
 * - `/thinking`, `/compact`, `/session`, `/stats` execute directly here over
 *   WS `local_command` (`set_thinking_level` / `get_available_thinking_levels`,
 *   `compact`, `get_state`, `get_session_stats`).
 * - `/model`, `/new`, `/export`, `/copy` are intercepted first in `apps/web`
 *   (`LocalCommandRegistry`) for native PocketAgent UX (model picker, new
 *   PocketAgent session action, HTML download, clipboard copy), while keeping
 *   RPC-backed handlers here so `GET /api/agents/pi/commands`,
 *   `SessionManager.wire`, and raw WS callers advertise and execute them
 *   without ever reaching the model as plain chat text.
 */
export const PI_SERVER_LOCAL_COMMANDS: readonly ServerLocalCommandDefinition[] = [
  { ...descriptorFor('model'), execution: 'server', handler: handleModel },
  { ...descriptorFor('thinking'), execution: 'server', handler: handleThinking },
  { ...descriptorFor('compact'), execution: 'server', handler: handleCompact },
  { ...descriptorFor('new'), execution: 'server', handler: handleNew },
  { ...descriptorFor('session'), execution: 'server', handler: handleSession },
  { ...descriptorFor('stats'), execution: 'server', handler: handleStats },
  { ...descriptorFor('export'), execution: 'server', handler: handleExport },
  { ...descriptorFor('copy'), execution: 'server', handler: handleCopy },
];
