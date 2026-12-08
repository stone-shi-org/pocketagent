import type { SessionArtifact, SlashCommandInfo } from '@pocketagent/protocol';

/**
 * UI-local slash command mirroring `agy` CLI's `/artifact` viewer.
 *
 * Intercepted in `AgentPane` before anything is sent to the agent (and without
 * resuming a killed session), so typing `/artifact` or `/artifacts [name]`
 * opens the session's Artifacts drawer directly.
 */
export const SESSION_ARTIFACT_SLASH_COMMAND: SlashCommandInfo = {
  name: 'artifact',
  description: 'Open session artifacts (plans, rendered images, files)',
  argumentHint: '[name]',
  aliases: ['artifacts'],
  source: 'pocketagent',
};

const ARTIFACT_COMMAND_RE = /^\/artifacts?(?:\s+([\s\S]*))?$/i;

/**
 * Parse a bare `/artifact` or `/artifacts [query]` prompt. Returns `null` for
 * any other text (including `/artifact-foo` or normal sentences).
 */
export function parseArtifactSlashCommand(text: string): { query: string } | null {
  const match = ARTIFACT_COMMAND_RE.exec(text.trim());
  if (!match) return null;
  return { query: (match[1] ?? '').trim() };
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
  const existingIndex = commands.findIndex(
    (c) =>
      c.name.toLowerCase() === 'artifact' ||
      c.name.toLowerCase() === 'artifacts' ||
      c.aliases.some((a) => {
        const lower = a.toLowerCase();
        return lower === 'artifact' || lower === 'artifacts';
      }),
  );
  if (existingIndex === -1) {
    return [SESSION_ARTIFACT_SLASH_COMMAND, ...commands];
  }
  // Ensure our description + alias are present while keeping the agent's slot.
  return commands.map((c, idx) =>
    idx === existingIndex
      ? {
          ...c,
          description: c.description || SESSION_ARTIFACT_SLASH_COMMAND.description,
          aliases: c.aliases.includes('artifacts') || c.name.toLowerCase() === 'artifacts'
            ? c.aliases
            : [...c.aliases, 'artifacts'],
          source: 'pocketagent',
        }
      : c,
  );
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
