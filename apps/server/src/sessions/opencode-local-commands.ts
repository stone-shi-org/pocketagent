import { OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS } from '@pocketagent/protocol';
import { OpencodeSession } from './opencode-session.js';
import {
  formatSlashCommandHelp,
  type LocalCommandSessionTarget,
  type ServerLocalCommandContext,
  type ServerLocalCommandDefinition,
  type ServerLocalCommandResult,
} from './local-commands.js';
import type { StructuredLikeSession } from './manager.js';

function descriptorFor(name: string) {
  const found = OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

function asOpencodeSession(
  session: StructuredLikeSession | LocalCommandSessionTarget,
): OpencodeSession | null {
  return session instanceof OpencodeSession ? session : null;
}

async function handleInit(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Repository initialization is only supported on live OpenCode structured sessions.',
    };
  }
  const result = await session.initProject(ctx.args);
  if (!result.ok) {
    return { kind: 'notice', level: 'error', text: `/init failed: ${result.error}` };
  }
  return {
    kind: 'command_output',
    text: 'Started repository initialization (`AGENTS.md`).',
  };
}

async function handleCompact(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Session compaction is only supported on live OpenCode structured sessions.',
    };
  }
  const result = await session.compactSession();
  if (!result.ok) {
    return { kind: 'notice', level: 'error', text: `/compact failed: ${result.error}` };
  }
  const idNote = result.compactionId ? ` (\`${result.compactionId}\`)` : '';
  return {
    kind: 'command_output',
    text: `Queued session history compaction${idNote}.`,
  };
}

async function handleUndo(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Undo is only supported on live OpenCode structured sessions.',
    };
  }
  const result = await session.undoLastMessage();
  if (!result.ok) {
    return { kind: 'command_output', text: result.error };
  }
  const fileNote =
    result.revertedFiles > 0
      ? ` (${result.revertedFiles} file${result.revertedFiles === 1 ? '' : 's'} reverted)`
      : '';
  return {
    kind: 'command_output',
    text: `Reverted session to message \`${result.messageID}\`${fileNote}. Run \`/redo\` to restore.`,
  };
}

async function handleRedo(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Redo is only supported on live OpenCode structured sessions.',
    };
  }
  const result = await session.redoLastMessage();
  if (!result.ok) {
    return { kind: 'command_output', text: result.error };
  }
  if (result.clearedAll) {
    return {
      kind: 'command_output',
      text: 'Restored reverted messages and file changes.',
    };
  }
  return {
    kind: 'command_output',
    text: `Moved revert boundary forward to message \`${result.messageID}\`. Run \`/redo\` again to restore further.`,
  };
}

async function handleShare(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Session sharing is only supported on live OpenCode structured sessions.',
    };
  }
  const result = await session.shareSession();
  if (!result.ok) {
    return {
      kind: result.unsupported ? 'command_output' : 'notice',
      ...(result.unsupported ? {} : { level: 'error' as const }),
      text: result.unsupported ? result.error : `/share failed: ${result.error}`,
    };
  }
  const lines = [
    result.url
      ? `Published session to ${result.url}`
      : 'Published session via OpenCode share.',
    'Disclosure: this session transcript is now published and viewable by anyone with the link.',
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleModelsFallback(
  ctx: ServerLocalCommandContext,
): Promise<ServerLocalCommandResult> {
  const session = asOpencodeSession(ctx.session);
  const arg = ctx.args.trim();
  if (session && arg) {
    const exact = session.availableModels.find(
      (m) =>
        m.value.toLowerCase() === arg.toLowerCase() ||
        m.displayName.toLowerCase() === arg.toLowerCase(),
    );
    const target = exact?.value ?? (arg.includes('/') ? arg : null);
    if (target) {
      await session.setModel(target);
      return { kind: 'command_output', text: `Requested model switch to \`${target}\`.` };
    }
  }
  const models = session?.availableModels ?? [];
  const current = session?.currentModel;
  if (models.length === 0) {
    return {
      kind: 'command_output',
      text: 'Use PocketAgent’s model picker in the composer (or WS `set_model` with `providerID/modelID`) to switch models.',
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
    `### Available Models (${filtered.length})`,
    ...(current ? [`- Active model: \`${current}\``] : []),
    ...shown.map((m) => {
      const marker = m.value === current ? ' *(active)*' : '';
      return `- \`${m.value}\` (${m.displayName})${marker}`;
    }),
    ...(filtered.length > shown.length ? [`- … and ${filtered.length - shown.length} more`] : []),
    '',
    'Run `/models <providerID/modelID>` or use PocketAgent’s model picker in the web UI.',
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

function handleSessionsFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const filterNote = ctx.args.trim() ? ` matching "${ctx.args.trim()}"` : '';
  return {
    kind: 'command_output',
    text: `Use PocketAgent’s session picker in the web UI to resume a saved opencode session${filterNote} (or start a session with \`resumeAgentSessionId\`).`,
  };
}

function handleHelp(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const commands = ctx.listCommands();
  return {
    kind: 'command_output',
    text: formatSlashCommandHelp(commands, ctx.args),
  };
}

/**
 * PA-235: OpenCode server-side local slash commands.
 *
 * - `/init`, `/compact` (`/summarize`), `/undo`, `/redo`, `/share` call
 *   OpenCode's dedicated HTTP routes (auto-dispatching v1 vs v2 `/api/*`).
 * - `/help` renders the merged command list (PocketAgent-handled built-ins,
 *   custom `/command` entries, and terminal-only entries).
 * - `/models`, `/sessions`, and `/share`'s publication disclosure dialog are
 *   intercepted first in `apps/web` (`LocalCommandRegistry`), while keeping
 *   handlers registered here so `GET /api/agents/opencode/commands`,
 *   `SessionManager.wire`, and raw WS callers advertise and execute them
 *   without ever falling through to the model as chat text.
 */
export const OPENCODE_SERVER_LOCAL_COMMANDS: readonly ServerLocalCommandDefinition[] = [
  { ...descriptorFor('init'), execution: 'server', handler: handleInit },
  { ...descriptorFor('compact'), execution: 'server', handler: handleCompact },
  { ...descriptorFor('undo'), execution: 'server', handler: handleUndo },
  { ...descriptorFor('redo'), execution: 'server', handler: handleRedo },
  { ...descriptorFor('share'), execution: 'server', handler: handleShare },
  { ...descriptorFor('models'), execution: 'server', handler: handleModelsFallback },
  { ...descriptorFor('sessions'), execution: 'server', handler: handleSessionsFallback },
  { ...descriptorFor('help'), execution: 'server', handler: handleHelp },
];
