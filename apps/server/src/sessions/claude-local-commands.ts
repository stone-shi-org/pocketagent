import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  isAutoApprovingAgentMode,
  isCustomClaudeProviderId,
  type AgentUsageInfo,
  type SlashCommandInfo,
} from '@pocketagent/protocol';
import type {
  McpServerStatus as SdkMcpServerStatus,
  SDKControlGetContextUsageResponse,
} from '@anthropic-ai/claude-agent-sdk';
import { WorkspaceError } from '../workspaces/index.js';
import { StructuredSession } from './structured-session.js';
import type {
  LocalCommandSessionTarget,
  ServerLocalCommandContext,
  ServerLocalCommandDefinition,
  ServerLocalCommandResult,
} from './local-commands.js';
import type { StructuredLikeSession } from './manager.js';

function descriptorFor(name: string) {
  const found = CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

function asClaudeSession(
  session: StructuredLikeSession | LocalCommandSessionTarget,
): StructuredSession | null {
  return session instanceof StructuredSession ? session : null;
}

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatContextUsageSection(usage: SDKControlGetContextUsageResponse): string[] {
  const lines: string[] = [];
  const pct =
    typeof usage.percentage === 'number' && Number.isFinite(usage.percentage)
      ? Math.round(usage.percentage)
      : usage.maxTokens > 0
        ? Math.round((usage.totalTokens / usage.maxTokens) * 100)
        : 0;
  lines.push(
    `- Usage: ${formatNumber(usage.totalTokens)} / ${formatNumber(usage.maxTokens)} tokens (${pct}%)`,
  );
  if (usage.isAutoCompactEnabled !== undefined) {
    const threshold =
      typeof usage.autoCompactThreshold === 'number'
        ? ` (threshold: ${formatNumber(usage.autoCompactThreshold)} tokens)`
        : '';
    lines.push(`- Auto-compact: ${usage.isAutoCompactEnabled ? 'enabled' : 'disabled'}${threshold}`);
  }
  if (Array.isArray(usage.categories) && usage.categories.length > 0) {
    const nonZero = usage.categories.filter((c) => c.tokens > 0);
    if (nonZero.length > 0) {
      const breakdown = nonZero
        .slice(0, 8)
        .map((c) => `${c.name}: ${formatNumber(c.tokens)}`)
        .join(', ');
      lines.push(`- Breakdown: ${breakdown}`);
    }
  }
  return lines;
}

function formatMcpServerSummary(server: SdkMcpServerStatus): string {
  const parts: string[] = [`- **${server.name}** — \`${server.status}\``];
  if (server.scope) parts.push(`(${server.scope})`);
  if (server.serverInfo?.name) {
    const ver = server.serverInfo.version ? ` v${server.serverInfo.version}` : '';
    parts.push(`[${server.serverInfo.name}${ver}]`);
  }
  if (Array.isArray(server.tools) && server.tools.length > 0) {
    parts.push(`· ${server.tools.length} tool${server.tools.length === 1 ? '' : 's'}`);
  }
  if (server.error) {
    parts.push(`— error: ${server.error}`);
  }
  return parts.join(' ');
}

function formatMcpServerDetail(server: SdkMcpServerStatus): string {
  const lines: string[] = [`### MCP Server: ${server.name}`, `- Status: \`${server.status}\``];
  if (server.scope) lines.push(`- Scope: ${server.scope}`);
  if (server.serverInfo?.name) {
    const ver = server.serverInfo.version ? ` v${server.serverInfo.version}` : '';
    lines.push(`- Server info: ${server.serverInfo.name}${ver}`);
  }
  if (server.config && typeof server.config === 'object') {
    const cfg = server.config as Record<string, unknown>;
    if (typeof cfg.type === 'string') lines.push(`- Transport: ${cfg.type}`);
    if (typeof cfg.url === 'string') lines.push(`- URL: ${cfg.url}`);
  }
  if (server.error) lines.push(`- Error: ${server.error}`);
  if (Array.isArray(server.tools)) {
    lines.push(`- Tools (${server.tools.length}):`);
    if (server.tools.length === 0) {
      lines.push('  - (none)');
    } else {
      for (const tool of server.tools) {
        const desc = tool.description ? ` — ${tool.description.replace(/\s+/g, ' ').slice(0, 120)}` : '';
        lines.push(`  - \`${tool.name}\`${desc}`);
      }
    }
  }
  return lines.join('\n');
}

function formatClaudeRateLimitWindows(usageList: readonly AgentUsageInfo[]): string[] {
  const claude = usageList.find((u) => u.agent === 'claude');
  if (!claude) return [];
  if (claude.error) {
    return [`- Rate limits: unavailable (${claude.error})`];
  }
  const windows = claude.windows ?? [];
  if (windows.length > 0) {
    return windows.map((w) => {
      const reset = w.resetsAtLabel ? ` (resets ${w.resetsAtLabel})` : '';
      return `- ${w.label}: ${Math.round(w.percentUsed)}% used${reset}`;
    });
  }
  if (claude.available && claude.percentUsed !== null) {
    const label = claude.windowLabel ?? 'Usage window';
    const reset = claude.resetsAtLabel ? ` (resets ${claude.resetsAtLabel})` : '';
    return [`- ${label}: ${Math.round(claude.percentUsed)}% used${reset}`];
  }
  return [];
}

function formatHelpLines(commands: readonly SlashCommandInfo[], filterRaw: string): string {
  const filter = filterRaw.trim().toLowerCase();
  const matches = filter
    ? commands.filter((c) => {
        if (c.name.toLowerCase().includes(filter)) return true;
        if (c.description.toLowerCase().includes(filter)) return true;
        return c.aliases.some((a) => a.toLowerCase().includes(filter));
      })
    : [...commands];

  if (matches.length === 0) {
    return filter
      ? `No slash commands matching "${filterRaw.trim()}".`
      : 'No slash commands available for this session.';
  }

  const pocketagent = matches.filter(
    (c) => c.source === 'pocketagent' && c.availability !== 'terminal-only',
  );
  const agent = matches.filter(
    (c) => c.source !== 'pocketagent' && c.availability !== 'terminal-only',
  );
  const terminalOnly = matches.filter((c) => c.availability === 'terminal-only');

  const formatRow = (c: SlashCommandInfo): string => {
    const hint = c.argumentHint ? ` ${c.argumentHint}` : '';
    const aliases = c.aliases.length > 0 ? ` (aliases: ${c.aliases.map((a) => `/${a}`).join(', ')})` : '';
    const desc = c.description || '—';
    const reason = c.availability === 'terminal-only' && c.availabilityReason ? ` [${c.availabilityReason}]` : '';
    return `- \`/${c.name}${hint}\`${aliases} — ${desc}${reason}`;
  };

  const sections: string[] = [
    filter
      ? `### Slash Commands matching "${filterRaw.trim()}" (${matches.length})`
      : `### Slash Commands (${matches.length})`,
  ];

  if (pocketagent.length > 0) {
    sections.push('', '**PocketAgent-handled**', ...pocketagent.map(formatRow));
  }
  if (agent.length > 0) {
    sections.push('', '**Agent commands & skills**', ...agent.map(formatRow));
  }
  if (terminalOnly.length > 0) {
    sections.push(
      '',
      '**Terminal-only** (available in terminal transport only)',
      ...terminalOnly.map(formatRow),
    );
  }
  return sections.join('\n');
}

async function handlePermissions(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Permission mode switching is only supported on live Claude structured sessions.',
    };
  }

  const arg = ctx.args.trim();
  const argLower = arg.toLowerCase();
  if (!arg || argLower === 'status' || argLower === 'list') {
    const current = session.currentMode ?? 'default';
    const modes = session.availableModes();
    const lines = [
      '### Permissions',
      `- Active mode: \`${current}\``,
      ...(session.spec.skipPermissions
        ? ['- Session Skip Permissions: enabled at spawn']
        : []),
      ...(session.globalBypassActive
        ? ['- Global Skip Permissions: enabled in Settings']
        : []),
      ...(session.autoApprovedByMode
        ? ['- Disclosure: this mode auto-approves tool actions without prompting.']
        : []),
      '',
      '**Available modes**',
      ...modes.map((m) => {
        const marker = m.id === current ? ' *(active)*' : '';
        const warn = isAutoApprovingAgentMode(m.id) ? ' · auto-approves' : '';
        return `- \`${m.id}\` (${m.name})${marker} — ${m.description}${warn}`;
      }),
      '',
      'Usage: `/permissions <mode>` (or use the Mode control in the session header).',
    ];
    return { kind: 'command_output', text: lines.join('\n') };
  }

  const result = await session.setMode(arg);
  if (!result.ok) {
    return { kind: 'command_output', text: result.error ?? `Could not switch permission mode to ${arg}.` };
  }
  const mode = result.mode!;
  const note = isAutoApprovingAgentMode(mode)
    ? '\nAuto-approval disclosure is active while this mode is enabled.'
    : '';
  return {
    kind: 'command_output',
    text: `Permission mode switched to \`${mode}\`.${note}`,
  };
}

async function handleStatus(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  const lines: string[] = ['### Session Status'];

  if (session) {
    lines.push(`- Agent: ${session.spec.agentDisplayName} (\`${session.spec.agent}\`)`);
    lines.push(`- Session ID: \`${session.id}\``);
    if (session.agentSessionId) {
      lines.push(`- Conversation ID: \`${session.agentSessionId}\``);
    }
    lines.push(`- Status: \`${session.status}\`${session.busy ? ' (busy)' : ''}`);
    lines.push(`- Working directory: \`${session.spec.cwd}\``);
    if (session.additionalDirectories.length > 0) {
      lines.push(
        `- Additional directories: ${session.additionalDirectories.map((d) => `\`${d}\``).join(', ')}`,
      );
    }
    if (session.currentModel) {
      lines.push(`- Model: \`${session.currentModel}\``);
    }
    lines.push(`- Effort: \`${session.currentEffort ?? 'default'}\``);
    lines.push(`- Permission mode: \`${session.currentMode ?? 'default'}\``);
    if (session.spec.skipPermissions || session.globalBypassActive) {
      lines.push(
        `- Skip permissions: enabled (${session.globalBypassActive ? 'global' : 'session'})`,
      );
    }

    const [accountResult, contextResult] = await Promise.allSettled([
      session.getAccountInfo(),
      session.getContextUsage(),
    ]);

    if (accountResult.status === 'fulfilled' && accountResult.value) {
      const acct = accountResult.value;
      const acctLines: string[] = [];
      if (acct.email) acctLines.push(`- Email: ${acct.email}`);
      if (acct.organization) acctLines.push(`- Organization: ${acct.organization}`);
      if (acct.subscriptionType) acctLines.push(`- Subscription: ${acct.subscriptionType}`);
      if (acct.apiProvider) acctLines.push(`- API provider: ${acct.apiProvider}`);
      if (acct.tokenSource) acctLines.push(`- Auth source: ${acct.tokenSource}`);
      else if (acct.apiKeySource) acctLines.push(`- API key source: ${acct.apiKeySource}`);
      if (acctLines.length > 0) {
        lines.push('', '**Account**', ...acctLines);
      }
    } else if (accountResult.status === 'rejected') {
      const msg =
        accountResult.reason instanceof Error
          ? accountResult.reason.message
          : String(accountResult.reason);
      lines.push('', '**Account**', `- Unavailable: ${msg}`);
    }

    if (contextResult.status === 'fulfilled' && contextResult.value) {
      lines.push('', '**Context**', ...formatContextUsageSection(contextResult.value));
    } else if (contextResult.status === 'rejected') {
      const msg =
        contextResult.reason instanceof Error
          ? contextResult.reason.message
          : String(contextResult.reason);
      lines.push('', '**Context**', `- Unavailable: ${msg}`);
    }
  } else {
    lines.push(`- Agent: \`${ctx.session.spec.agent}\``);
    lines.push(`- Session ID: \`${ctx.session.id}\``);
    lines.push(`- Working directory: \`${ctx.session.spec.cwd}\``);
  }

  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleAgents(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Subagent listing is only supported on live Claude structured sessions.',
    };
  }
  const agents = await session.getSupportedAgents();
  if (agents === null) {
    return {
      kind: 'command_output',
      text: 'Subagent listing is not supported by this Claude SDK build.',
    };
  }
  const filter = ctx.args.trim().toLowerCase();
  const filtered = filter
    ? agents.filter(
        (a) =>
          a.name.toLowerCase().includes(filter) ||
          a.description.toLowerCase().includes(filter) ||
          (a.model?.toLowerCase().includes(filter) ?? false),
      )
    : agents;

  if (filtered.length === 0) {
    return {
      kind: 'command_output',
      text: filter
        ? `No subagents matching "${ctx.args.trim()}".`
        : 'No subagents available for this session.',
    };
  }

  const lines = [
    filter
      ? `### Subagents matching "${ctx.args.trim()}" (${filtered.length})`
      : `### Available Subagents (${filtered.length})`,
    ...filtered.map((a) => {
      const model = a.model ? ` *(model: \`${a.model}\`)*` : '';
      const desc = a.description ? ` — ${a.description.replace(/\s+/g, ' ').trim()}` : '';
      return `- **${a.name}**${model}${desc}`;
    }),
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleMcp(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'MCP server controls are only supported on live Claude structured sessions.',
    };
  }

  const tokens = ctx.args.trim() ? ctx.args.trim().split(/\s+/) : [];
  const sub = (tokens[0] ?? 'status').toLowerCase();
  const rest = tokens.slice(1).join(' ').trim();

  if (sub === 'status' || sub === 'list') {
    const servers = await session.getMcpServerStatus();
    if (servers === null) {
      return {
        kind: 'command_output',
        text: 'MCP server status is not supported by this Claude SDK build.',
      };
    }
    if (servers.length === 0) {
      return { kind: 'command_output', text: 'No MCP servers configured for this session.' };
    }
    const lines = [
      `### MCP Servers (${servers.length})`,
      ...servers.map(formatMcpServerSummary),
      '',
      'Usage: `/mcp [status | info <name> | reconnect <name> | enable <name> | disable <name>]`',
    ];
    return { kind: 'command_output', text: lines.join('\n') };
  }

  if (sub === 'reconnect') {
    if (!rest) {
      return { kind: 'command_output', text: 'Usage: `/mcp reconnect <server-name>`' };
    }
    await session.reconnectMcpServer(rest);
    const updated = await session.getMcpServerStatus().catch(() => null);
    const match = updated?.find((s) => s.name === rest);
    return {
      kind: 'command_output',
      text: match
        ? `Reconnected MCP server **${rest}** (status: \`${match.status}\`).`
        : `Reconnected MCP server **${rest}**.`,
    };
  }

  if (sub === 'enable' || sub === 'disable') {
    if (!rest) {
      return { kind: 'command_output', text: `Usage: \`/mcp ${sub} <server-name>\`` };
    }
    const enabled = sub === 'enable';
    await session.toggleMcpServer(rest, enabled);
    const updated = await session.getMcpServerStatus().catch(() => null);
    const match = updated?.find((s) => s.name === rest);
    return {
      kind: 'command_output',
      text: match
        ? `${enabled ? 'Enabled' : 'Disabled'} MCP server **${rest}** (status: \`${match.status}\`).`
        : `${enabled ? 'Enabled' : 'Disabled'} MCP server **${rest}**.`,
    };
  }

  if (sub === 'toggle') {
    const serverName = tokens[1]?.trim() ?? '';
    if (!serverName) {
      return { kind: 'command_output', text: 'Usage: `/mcp toggle <server-name> [on|off]`' };
    }
    const explicit = tokens[2]?.toLowerCase();
    let nextEnabled: boolean;
    if (explicit === 'on' || explicit === 'enable' || explicit === 'enabled' || explicit === 'true') {
      nextEnabled = true;
    } else if (
      explicit === 'off' ||
      explicit === 'disable' ||
      explicit === 'disabled' ||
      explicit === 'false'
    ) {
      nextEnabled = false;
    } else {
      const servers = await session.getMcpServerStatus();
      const current = servers?.find((s) => s.name === serverName);
      if (!current) {
        return {
          kind: 'command_output',
          text: `MCP server "${serverName}" not found. Run \`/mcp\` to list configured servers.`,
        };
      }
      nextEnabled = current.status === 'disabled';
    }
    await session.toggleMcpServer(serverName, nextEnabled);
    return {
      kind: 'command_output',
      text: `${nextEnabled ? 'Enabled' : 'Disabled'} MCP server **${serverName}**.`,
    };
  }

  // `/mcp info <name>` or `/mcp <server-name>`
  const targetName = sub === 'info' ? rest : ctx.args.trim();
  if (!targetName) {
    return {
      kind: 'command_output',
      text: 'Usage: `/mcp [status | info <name> | reconnect <name> | enable <name> | disable <name>]`',
    };
  }
  const servers = await session.getMcpServerStatus();
  if (servers === null) {
    return {
      kind: 'command_output',
      text: 'MCP server status is not supported by this Claude SDK build.',
    };
  }
  const match = servers.find((s) => s.name.toLowerCase() === targetName.toLowerCase());
  if (!match) {
    const available = servers.map((s) => `\`${s.name}\``).join(', ');
    return {
      kind: 'command_output',
      text: available
        ? `Unknown MCP server or subcommand "${targetName}". Configured servers: ${available}.\nUsage: \`/mcp [status | info <name> | reconnect <name> | enable <name> | disable <name>]\``
        : `Unknown MCP server or subcommand "${targetName}". No MCP servers are configured.`,
    };
  }
  return { kind: 'command_output', text: formatMcpServerDetail(match) };
}

async function handleTasks(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Background task controls are only supported on live Claude structured sessions.',
    };
  }

  const tasks = session.listBackgroundTasks();
  const tokens = ctx.args.trim() ? ctx.args.trim().split(/\s+/) : [];
  const sub = (tokens[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'status') {
    if (tasks.length === 0) {
      return { kind: 'command_output', text: 'No background tasks running.' };
    }
    const lines = [
      `### Background Tasks (${tasks.length})`,
      ...tasks.map((t, idx) => {
        const type = t.type ? ` [${t.type}]` : '';
        const desc = t.description || 'background task';
        return `${idx + 1}. \`${t.id}\`${type} — ${desc}`;
      }),
      '',
      'Stop a task with `/tasks stop <id|number>` or `/tasks stop all`.',
    ];
    return { kind: 'command_output', text: lines.join('\n') };
  }

  if (sub === 'stop' || sub === 'kill' || sub === 'cancel') {
    const target = tokens.slice(1).join(' ').trim();
    if (!target) {
      return {
        kind: 'command_output',
        text: 'Usage: `/tasks stop <id|number|all>` (or `/bashes stop <id|number|all>`).',
      };
    }

    if (target.toLowerCase() === 'all') {
      if (tasks.length === 0) {
        return { kind: 'command_output', text: 'No background tasks running.' };
      }
      const results = await Promise.allSettled(tasks.map((t) => session.stopBackgroundTask(t.id)));
      const succeeded = results.filter((r) => r.status === 'fulfilled').length;
      const failed = results.length - succeeded;
      return {
        kind: 'command_output',
        text:
          failed > 0
            ? `Stopped ${succeeded} of ${results.length} background tasks (${failed} failed).`
            : `Stopped ${succeeded} background task${succeeded === 1 ? '' : 's'}.`,
      };
    }

    let taskId = target;
    if (/^\d+$/.test(target)) {
      const idx = Number.parseInt(target, 10) - 1;
      const matched = tasks[idx];
      if (!matched) {
        return {
          kind: 'command_output',
          text:
            tasks.length > 0
              ? `No background task #${target}. Active tasks: 1–${tasks.length}.`
              : 'No background tasks running.',
        };
      }
      taskId = matched.id;
    }

    await session.stopBackgroundTask(taskId);
    return { kind: 'command_output', text: `Stopped background task \`${taskId}\`.` };
  }

  return {
    kind: 'command_output',
    text: 'Usage: `/tasks [list | stop <id|number|all>]` (alias: `/bashes`).',
  };
}

async function handleCost(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  const lines: string[] = ['### Usage & Cost'];

  if (session) {
    const totals = session.usageTotals;
    lines.push(`- Session spend: $${totals.costUsd.toFixed(4)}`);
    lines.push(
      `- Tokens (this session): ${formatNumber(totals.inputTokens)} input · ${formatNumber(totals.outputTokens)} output`,
    );
    lines.push(
      `- Turns: ${totals.turns}${totals.durationMs > 0 ? ` · Duration: ${formatDurationMs(totals.durationMs)}` : ''}`,
    );

    const contextUsage = await session.getContextUsage().catch(() => null);
    if (contextUsage) {
      const pct =
        typeof contextUsage.percentage === 'number' && Number.isFinite(contextUsage.percentage)
          ? Math.round(contextUsage.percentage)
          : contextUsage.maxTokens > 0
            ? Math.round((contextUsage.totalTokens / contextUsage.maxTokens) * 100)
            : 0;
      lines.push(
        `- Context window: ${formatNumber(contextUsage.totalTokens)} / ${formatNumber(contextUsage.maxTokens)} (${pct}%)`,
      );
      if (contextUsage.apiUsage) {
        const u = contextUsage.apiUsage;
        if (u.cache_read_input_tokens > 0 || u.cache_creation_input_tokens > 0) {
          lines.push(
            `- Prompt cache: ${formatNumber(u.cache_read_input_tokens)} read · ${formatNumber(u.cache_creation_input_tokens)} created`,
          );
        }
      }
    }

    if (isCustomClaudeProviderId(session.spec.agent)) {
      lines.push(
        '- Note: Custom provider costs reported by Claude Code use Anthropic list pricing, not your third-party provider billing.',
      );
    } else if (ctx.services.usage) {
      const usageList = await ctx.services.usage.list().catch(() => []);
      const windowLines = formatClaudeRateLimitWindows(usageList);
      if (windowLines.length > 0) {
        lines.push('', '**Account Rate Limits**', ...windowLines);
      }
    }
  } else {
    lines.push('- Session usage totals are only tracked on live structured sessions.');
  }

  return { kind: 'command_output', text: lines.join('\n') };
}

function handleHelp(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const commands = ctx.listCommands();
  return {
    kind: 'command_output',
    text: formatHelpLines(commands, ctx.args),
  };
}

async function handleAddDir(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  const currentDirs = session?.additionalDirectories ?? [];
  const rawDir = ctx.args.trim();

  if (!rawDir) {
    const lines = [
      '### Additional Directories',
      `- Working directory: \`${ctx.session.spec.cwd}\``,
      currentDirs.length > 0
        ? `- Additional directories: ${currentDirs.map((d) => `\`${d}\``).join(', ')}`
        : '- Additional directories: none',
      '',
      'Claude Code only accepts `additionalDirectories` at process spawn time. Run `/add-dir <directory>` (inside a configured workspace root) to restart this session with the extra directory attached while resuming the conversation.',
    ];
    return { kind: 'command_output', text: lines.join('\n') };
  }

  const workspaces = ctx.services.workspaces;
  if (!workspaces) {
    return {
      kind: 'command_output',
      text: 'Workspace validation service is unavailable on this server.',
    };
  }

  const candidate = rawDir.startsWith('~')
    ? path.join(os.homedir(), rawDir.slice(1))
    : path.isAbsolute(rawDir)
      ? rawDir
      : path.resolve(ctx.session.spec.cwd, rawDir);

  let resolved: string;
  try {
    resolved = await workspaces.resolveWorkspacePath(candidate);
  } catch (err) {
    const message =
      err instanceof WorkspaceError || err instanceof Error
        ? err.message
        : 'Directory could not be validated.';
    return {
      kind: 'command_output',
      text: `Cannot add directory "${rawDir}": ${message}`,
    };
  }

  if (resolved === ctx.session.spec.cwd || currentDirs.includes(resolved)) {
    return {
      kind: 'command_output',
      text: `Directory is already accessible in this session: \`${resolved}\`.`,
    };
  }

  return {
    kind: 'command_output',
    text:
      `Validated directory \`${resolved}\` (within configured workspace roots).\n` +
      'Claude Code only accepts `additionalDirectories` at spawn time — restart this session with this directory attached (via the PocketAgent UI confirmation prompt or `POST /api/sessions` with `additionalDirectories`) to resume the conversation with access to it.',
  };
}

async function handleReloadSkills(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Skill reload is only supported on live Claude structured sessions.',
    };
  }
  const result = await session.reloadSkills();
  if (result === null) {
    return {
      kind: 'command_output',
      text: 'Skill reload is not supported by this Claude SDK build.',
    };
  }
  const skills = Array.isArray(result.skills) ? result.skills : [];
  if (skills.length === 0) {
    return { kind: 'command_output', text: 'Reloaded skills from disk (0 skills found).' };
  }
  const names = skills.slice(0, 20).map((s) => `\`/${s.name}\``).join(', ');
  const more = skills.length > 20 ? `, and ${skills.length - 20} more` : '';
  return {
    kind: 'command_output',
    text: `Reloaded ${skills.length} skill${skills.length === 1 ? '' : 's'} from disk: ${names}${more}.`,
  };
}

async function handleReloadPlugins(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asClaudeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Plugin reload is only supported on live Claude structured sessions.',
    };
  }
  const result = await session.reloadPlugins();
  if (result === null) {
    return {
      kind: 'command_output',
      text: 'Plugin reload is not supported by this Claude SDK build.',
    };
  }
  const plugins = Array.isArray(result.plugins) ? result.plugins : [];
  const commands = Array.isArray(result.commands) ? result.commands : [];
  const agents = Array.isArray(result.agents) ? result.agents : [];
  const mcpServers = Array.isArray(result.mcpServers) ? result.mcpServers : [];
  const lines = [
    '### Reloaded Plugins',
    `- Plugins: ${plugins.length}${
      plugins.length > 0
        ? ` (${plugins.map((p) => (p.version ? `${p.name}@${p.version}` : p.name)).join(', ')})`
        : ''
    }`,
    `- Commands: ${commands.length} · Subagents: ${agents.length} · MCP servers: ${mcpServers.length}`,
  ];
  if (typeof result.error_count === 'number' && result.error_count > 0) {
    lines.push(`- Errors: ${result.error_count}`);
  }
  return { kind: 'command_output', text: lines.join('\n') };
}

function handleResumeFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const filterNote = ctx.args.trim() ? ` matching "${ctx.args.trim()}"` : '';
  return {
    kind: 'command_output',
    text: `Use PocketAgent's conversation picker in the web UI to resume a saved Claude conversation${filterNote} (or start a session with \`resumeAgentSessionId\`).`,
  };
}

function handleExportFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const events = ctx.session.buffer.replayAfter(0).events.map((e) => e.event);
  const lines: string[] = [`# Session Transcript (\`${ctx.session.id}\`)`];
  let count = 0;
  for (const event of events) {
    if (event.kind === 'user_prompt') {
      lines.push('', '## User', event.text);
      count++;
    } else if (event.kind === 'text') {
      lines.push('', '## Assistant', event.text);
      count++;
    }
  }
  if (count === 0) {
    return {
      kind: 'command_output',
      text: 'No conversation messages in this session buffer to export yet.',
    };
  }
  return { kind: 'command_output', text: lines.join('\n') };
}

/**
 * PA-233: Claude Code server-side local slash commands (shared across stock
 * `claude` and all `custom-claude:*` providers via `agents: ['claude']`).
 *
 * Browser-backed commands (`/resume`, `/export`, `/add-dir`, and bare
 * `/permissions`) are intercepted first by `LocalCommandRegistry` in `apps/web`
 * for native PocketAgent UI controls, while keeping server handlers registered
 * here so raw WS / non-browser callers never fall through to the model and
 * never receive an "isn't available in this environment" reply.
 */
export const CLAUDE_SERVER_LOCAL_COMMANDS: readonly ServerLocalCommandDefinition[] = [
  { ...descriptorFor('permissions'), execution: 'server', handler: handlePermissions },
  { ...descriptorFor('status'), execution: 'server', handler: handleStatus },
  { ...descriptorFor('agents'), execution: 'server', handler: handleAgents },
  { ...descriptorFor('mcp'), execution: 'server', handler: handleMcp },
  { ...descriptorFor('tasks'), execution: 'server', handler: handleTasks },
  { ...descriptorFor('resume'), execution: 'server', handler: handleResumeFallback },
  { ...descriptorFor('export'), execution: 'server', handler: handleExportFallback },
  { ...descriptorFor('cost'), execution: 'server', handler: handleCost },
  { ...descriptorFor('help'), execution: 'server', handler: handleHelp },
  { ...descriptorFor('add-dir'), execution: 'server', handler: handleAddDir },
  { ...descriptorFor('reload-skills'), execution: 'server', handler: handleReloadSkills },
  { ...descriptorFor('reload-plugins'), execution: 'server', handler: handleReloadPlugins },
];
