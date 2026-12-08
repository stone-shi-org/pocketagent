import {
  ARTIFACT_LOCAL_COMMAND_DESCRIPTOR,
  mergeLocalSlashCommands,
  parseSlashCommandInvocation,
  type SessionArtifact,
  type SlashCommandInfo,
} from '@pocketagent/protocol';

/**
 * UI-local slash command mirroring `agy` CLI's `/artifact` viewer.
 *
 * Now registered on `defaultLocalCommandRegistry` (`apps/web/src/agent/local-commands.ts`)
 * as part of PA-232; this module keeps the artifact-matching helper and thin
 * compatibility wrappers around the shared protocol parser/merger.
 */
export const SESSION_ARTIFACT_SLASH_COMMAND: SlashCommandInfo = {
  name: ARTIFACT_LOCAL_COMMAND_DESCRIPTOR.name,
  description: ARTIFACT_LOCAL_COMMAND_DESCRIPTOR.description,
  argumentHint: ARTIFACT_LOCAL_COMMAND_DESCRIPTOR.argumentHint ?? '',
  aliases: [...(ARTIFACT_LOCAL_COMMAND_DESCRIPTOR.aliases ?? [])],
  source: 'pocketagent',
};

/**
 * Parse a bare `/artifact` or `/artifacts [query]` prompt. Returns `null` for
 * any other text (including `/artifact-foo` or normal sentences).
 */
export function parseArtifactSlashCommand(text: string): { query: string } | null {
  const parsed = parseSlashCommandInvocation(text);
  if (!parsed) return null;
  if (parsed.name !== 'artifact' && parsed.name !== 'artifacts') return null;
  return { query: parsed.args };
}

/**
 * Add `/artifact` to the slash-command picker when a session supports artifacts,
 * without duplicating it if the agent already advertised `/artifact` or `/artifacts`.
 */
export function mergeSessionArtifactCommand(
  commands: readonly SlashCommandInfo[],
  enabled: boolean,
): SlashCommandInfo[] {
  if (!enabled) return [...commands];
  return mergeLocalSlashCommands(commands, [ARTIFACT_LOCAL_COMMAND_DESCRIPTOR]);
}

function basename(name: string): string {
  const idx = name.lastIndexOf('/');
  return idx === -1 ? name : name.slice(idx + 1);
}

/**
 * Pick the best-matching artifact for `/artifact <query>`:
 * exact relative path -> exact basename -> basename prefix -> substring match,
 * preferring primary (non-scratch) artifacts at each tier.
 */
export function matchSessionArtifact(
  artifacts: readonly SessionArtifact[],
  query: string,
): SessionArtifact | null {
  const needle = query.trim().toLowerCase();
  if (!needle || artifacts.length === 0) return null;

  const ordered = [
    ...artifacts.filter((a) => !a.scratch),
    ...artifacts.filter((a) => Boolean(a.scratch)),
  ];

  const exactPath = ordered.find((a) => a.name.toLowerCase() === needle);
  if (exactPath) return exactPath;

  const exactBase = ordered.find((a) => basename(a.name).toLowerCase() === needle);
  if (exactBase) return exactBase;

  const prefixBase = ordered.find((a) => basename(a.name).toLowerCase().startsWith(needle));
  if (prefixBase) return prefixBase;

  return ordered.find((a) => a.name.toLowerCase().includes(needle)) ?? null;
}
