import {
  AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  isAutoApprovingAgentMode,
} from '@pocketagent/protocol';
import { AgySession } from './agy-session.js';
import type {
  LocalCommandSessionTarget,
  ServerLocalCommandContext,
  ServerLocalCommandDefinition,
  ServerLocalCommandResult,
} from './local-commands.js';
import type { StructuredLikeSession } from './manager.js';

function descriptorFor(name: string) {
  const found = AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

function asAgySession(
  session: StructuredLikeSession | LocalCommandSessionTarget,
): AgySession | null {
  return session instanceof AgySession ? session : null;
}

async function handleModel(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asAgySession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Use PocketAgent’s model picker in the composer (or WS `set_model`) to switch agy models.',
    };
  }
  const arg = ctx.args.trim();
  const models = session.availableModels;
  if (arg) {
    const exact = models.find(
      (m) =>
        m.value.toLowerCase() === arg.toLowerCase() ||
        m.displayName.toLowerCase() === arg.toLowerCase(),
    );
    const target = exact?.value ?? (models.length === 0 ? arg : null);
    if (target) {
      const result = await session.setModelWithResult(target);
      if (!result.ok) {
        return { kind: 'notice', level: 'warn', text: `/model failed: ${result.error}` };
      }
      return { kind: 'command_output', text: `Switched agy model to \`${result.model}\`.` };
    }
  }

  const current = session.currentModel;
  if (models.length === 0) {
    return {
      kind: 'command_output',
      text: current
        ? `Active model: \`${current}\`. Run \`/model <model>\` or use PocketAgent’s model picker.`
        : 'No models available from agy yet. Run `/model <model>` or use PocketAgent’s model picker.',
    };
  }

  const filtered = arg
    ? models.filter(
        (m) =>
          m.value.toLowerCase().includes(arg.toLowerCase()) ||
          m.displayName.toLowerCase().includes(arg.toLowerCase()),
      )
    : models;
  if (filtered.length === 0) {
    return { kind: 'command_output', text: `No agy models matching "${arg}".` };
  }

  const lines = [
    `### Available agy Models (${filtered.length})`,
    ...(current ? [`- Active model: \`${current}\``] : []),
    ...filtered.map((m) => {
      const marker = m.value === current ? ' *(active)*' : '';
      return `- \`${m.value}\` (${m.displayName})${marker}`;
    }),
    '',
    'Run `/model <model>` or use PocketAgent’s model picker in the web UI.',
  ];
  return { kind: 'command_output', text: lines.join('\n') };
}

async function handleMode(ctx: ServerLocalCommandContext): Promise<ServerLocalCommandResult> {
  const session = asAgySession(ctx.session);
  if (!session) {
    return {
      kind: 'command_output',
      text: 'Use PocketAgent’s mode picker in the composer (or WS `set_mode`) to switch agy operating modes.',
    };
  }

  const arg = ctx.args.trim();
  const argLower = arg.toLowerCase();
  const modes = session.availableModes;
  if (!arg || argLower === 'status' || argLower === 'list') {
    const current = session.currentMode ?? 'default';
    const lines = [
      '### Agent Mode',
      `- Active mode: \`${current}\``,
      ...(session.spec.skipPermissions
        ? ['- Session Skip Permissions: enabled at spawn']
        : []),
      ...(session.bypassedBySettings
        ? ['- Host agy settings.json: auto-approval active']
        : []),
      ...(session.autoApprovedByMode
        ? ['- Disclosure: this mode auto-approves tool actions without prompting.']
        : []),
    ];
    if (modes.length > 0) {
      lines.push(
        '',
        '**Available modes**',
        ...modes.map((m) => {
          const marker = m.id === current ? ' *(active)*' : '';
          const warn = isAutoApprovingAgentMode(m.id) ? ' · auto-approves' : '';
          const desc = m.description ? ` — ${m.description}` : '';
          return `- \`${m.id}\` (${m.name})${marker}${desc}${warn}`;
        }),
      );
    }
    lines.push('', 'Usage: `/mode <mode>` (or use the Mode control in the composer).');
    return { kind: 'command_output', text: lines.join('\n') };
  }

  const matched = modes.find(
    (m) => m.id.toLowerCase() === argLower || m.name.toLowerCase() === argLower,
  );
  const target = matched?.id ?? arg;
  const result = await session.setModeWithResult(target);
  if (!result.ok) {
    return { kind: 'command_output', text: result.error };
  }
  const note = isAutoApprovingAgentMode(result.mode)
    ? '\nAuto-approval disclosure is active while this mode is enabled.'
    : '';
  return {
    kind: 'command_output',
    text: `Agent mode switched to \`${result.mode}\`.${note}`,
  };
}

function handleResumeFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const filterNote = ctx.args.trim() ? ` matching "${ctx.args.trim()}"` : '';
  return {
    kind: 'command_output',
    text: `Use PocketAgent’s session picker in the web UI to resume a saved agy conversation${filterNote} (or start a session with \`resumeAgentSessionId\`).`,
  };
}

/**
 * PA-237: Server-side registrations for agy's PocketAgent-handled local slash
 * commands (`/model`, `/mode`, `/resume`).
 *
 * The web UI intercepts all of these first in `LocalCommandRegistry` to open
 * PocketAgent's native model picker, mode picker (with PA-184 auto-approval
 * disclosure), and agy conversation resume picker. Registering them here too
 * guarantees:
 * - `GET /api/agents/agy/commands` and `SessionManager.wire` advertise them
 *   alongside ACP `available_commands_update` with `source: 'pocketagent'`
 *   (and ACP entries win their slot on name collision).
 * - Non-browser / raw WS callers never fall through to `AgySession.prompt` or
 *   send `/model`, `/mode`, or `/resume` as plain text to the agent.
 */
export const AGY_SERVER_LOCAL_COMMANDS: readonly ServerLocalCommandDefinition[] = [
  { ...descriptorFor('model'), execution: 'server', handler: handleModel },
  { ...descriptorFor('mode'), execution: 'server', handler: handleMode },
  { ...descriptorFor('resume'), execution: 'server', handler: handleResumeFallback },
];
