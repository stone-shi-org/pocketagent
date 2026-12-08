import { CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS } from '@pocketagent/protocol';
import type {
  ServerLocalCommandContext,
  ServerLocalCommandDefinition,
  ServerLocalCommandResult,
} from './local-commands.js';

function descriptorFor(name: string) {
  const found = CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

function handleNewFallback(): ServerLocalCommandResult {
  return {
    kind: 'command_output',
    text: 'Use PocketAgent in the web UI (or `POST /api/sessions`) to start a new Codex session in this workspace.',
  };
}

function handleResumeFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const filterNote = ctx.args.trim() ? ` matching "${ctx.args.trim()}"` : '';
  return {
    kind: 'command_output',
    text: `Use PocketAgent's session picker in the web UI to resume a saved Codex chat${filterNote} (or start a session with \`resumeAgentSessionId\`).`,
  };
}

function handleForkFallback(): ServerLocalCommandResult {
  return {
    kind: 'command_output',
    text: 'Use PocketAgent in the web UI (or `POST /api/sessions` with `resumeAgentSessionId` and `forkSession: true`) to fork this Codex thread.',
  };
}

function handleMentionFallback(ctx: ServerLocalCommandContext): ServerLocalCommandResult {
  const query = ctx.args.trim();
  return {
    kind: 'command_output',
    text: query
      ? `Use \`@${query}\` in the PocketAgent composer to mention a workspace file.`
      : 'Type `@` in the PocketAgent composer to open the file mention picker.',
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
 * PA-234: Server-side fallback registrations for Codex's browser-backed local
 * slash commands (`/new`, `/resume`, `/fork`, `/mention`, `/export`).
 *
 * The web UI intercepts all of these first in `LocalCommandRegistry` to run
 * native PocketAgent session/composer actions, while keeping them registered
 * here ensures:
 * - `GET /api/agents/codex/commands` and `SessionManager.wire` advertise them
 *   with `source: 'pocketagent'`.
 * - Non-browser / raw WS callers never fall through to `CodexSession.prompt`
 *   or send `/new` / `/resume` / `/fork` / `/mention` as plain text to the model.
 */
export const CODEX_SERVER_LOCAL_COMMANDS: readonly ServerLocalCommandDefinition[] = [
  { ...descriptorFor('new'), execution: 'server', handler: handleNewFallback },
  { ...descriptorFor('resume'), execution: 'server', handler: handleResumeFallback },
  { ...descriptorFor('fork'), execution: 'server', handler: handleForkFallback },
  { ...descriptorFor('mention'), execution: 'server', handler: handleMentionFallback },
  { ...descriptorFor('export'), execution: 'server', handler: handleExportFallback },
];
