import { isCustomClaudeProviderId, type AgentInfo } from '@pocketagent/protocol';

/**
 * The three primary coding agents surfaced at the top level of the session
 * composer, in display order. Kept explicit rather than inferring from
 * registry registration order so the composer stays a predictable 3-card
 * choice even as secondary adapters are added or reordered server-side.
 */
export const PRIMARY_CODING_AGENT_IDS = ['claude', 'codex', 'agy'] as const;

const PRIMARY_SET = new Set<string>(PRIMARY_CODING_AGENT_IDS);

export interface PartitionedComposerAgents {
  /** Primary 3 coding agents (`claude`, `codex`, `agy`), always shown in canonical order. */
  primary: AgentInfo[];
  /** Configured `custom-claude:*` providers, surfaced under Claude Code's Provider row. */
  customClaudeProviders: AgentInfo[];
  /** Installed secondary agents (`opencode`, `pi`, `shell`, …); uninstalled ones are hidden. */
  secondary: AgentInfo[];
}

export function partitionComposerAgents(agents: readonly AgentInfo[]): PartitionedComposerAgents {
  const byId = new Map<string, AgentInfo>();
  for (const agent of agents) byId.set(agent.id, agent);

  const primary: AgentInfo[] = [];
  for (const id of PRIMARY_CODING_AGENT_IDS) {
    const found = byId.get(id);
    if (found) primary.push(found);
  }

  const customClaudeProviders: AgentInfo[] = [];
  const secondary: AgentInfo[] = [];
  for (const agent of agents) {
    if (PRIMARY_SET.has(agent.id)) continue;
    if (isCustomClaudeProviderId(agent.id)) {
      customClaudeProviders.push(agent);
    } else if (agent.available) {
      secondary.push(agent);
    }
  }

  return { primary, customClaudeProviders, secondary };
}

/**
 * Default agent when opening the composer: first installed primary coding
 * agent (`claude` → `codex` → `agy`), falling back to the first installed
 * secondary agent, then the first primary agent (so a fresh host with no CLIs
 * yet still lands on Claude Code and prompts setup rather than an empty state).
 */
export function pickInitialComposerAgent(agents: readonly AgentInfo[]): AgentInfo | null {
  const { primary, secondary } = partitionComposerAgents(agents);
  return (
    primary.find((a) => a.available) ??
    secondary.find((a) => a.available) ??
    primary[0] ??
    agents[0] ??
    null
  );
}

export function isClaudeFamilyAgent(agentId: string): boolean {
  return agentId === 'claude' || isCustomClaudeProviderId(agentId);
}

/** Compact label for the 3-up agent card row; full `displayName` stays in `title` / `aria-label`. */
export function composerCardLabel(agent: Pick<AgentInfo, 'id' | 'displayName'>): string {
  if (agent.id === 'agy') return 'Antigravity';
  return agent.displayName;
}
