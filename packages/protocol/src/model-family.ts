import { isCustomClaudeProviderId } from './session.js';

/**
 * PA-198: Model-family inference and reviewer selection for review-loop
 * orchestration.
 *
 * Kept in `packages/protocol` so both the server (authoritative reviewer
 * selection and ledger) and the web webhook editor (live cross-family hints)
 * share a single definition of model families.
 */

/** Participant (worker or candidate reviewer) in a review loop. */
export interface ReviewLoopParticipant {
  agent: string;
  /** Explicit model configured on the entry / label, or null for agent default. */
  model?: string | null;
  /**
   * Resolved effective model id (from explicit `model`, custom Claude provider
   * `defaultModel`, or cached `agent_defaults.model`). Used for family
   * classification when `model` is omitted.
   */
  effectiveModel?: string | null;
}

export interface SelectedReviewLoopReviewer {
  agent: string;
  model: string | null;
  effectiveModel: string | null;
  family: string;
  workerFamily: string;
  sameFamily: boolean;
  /**
   * Required bold opening line when `sameFamily` is true, else `null`.
   * Exact format specified by PA-198:
   * `**⚠ Same-model-family review: <reviewer> reviews <worker>.**`
   */
  sameFamilyWarning: string | null;
}

/**
 * Compute the server-enforced subagent action budget for one review loop:
 * `(maxRounds + 1) × 2` (PA-198).
 */
export function reviewLoopActionBudget(maxRounds: number): number {
  const clamped = Math.max(1, Math.floor(maxRounds));
  return (clamped + 1) * 2;
}

/**
 * Compute the server-enforced subagent action budget for an epic orchestration
 * run: `children × (maxRounds + 1) × 2` (PA-200).
 */
export function epicOrchestrationActionBudget(childCount: number, maxRounds: number): number {
  const clampedChildren = Math.max(1, Math.floor(childCount));
  const clampedRounds = Math.max(1, Math.floor(maxRounds));
  return clampedChildren * (clampedRounds + 1) * 2;
}

/**
 * Format an agent + optional model into a concise label for warnings and logs,
 * e.g. `claude (claude-sonnet-4-6)` or `codex`.
 */
export function formatAgentModelLabel(agent: string, model?: string | null): string {
  const m = model?.trim();
  return m ? `${agent} (${m})` : agent;
}

/** Exact bold warning required when reviewer and worker share a model family. */
export function sameModelFamilyWarning(reviewerLabel: string, workerLabel: string): string {
  return `**⚠ Same-model-family review: ${reviewerLabel} reviews ${workerLabel}.**`;
}

/**
 * Infer the model family (vendor/lineage) of a coding agent + model pair.
 *
 * Rules (PA-198):
 * - A custom Claude provider (`custom-claude:*`) is judged strictly by its
 *   model — never assumed to be Anthropic just because it runs the `claude` CLI.
 * - Explicit provider prefixes (`anthropic/...`, `openai/...`, `google/...`,
 *   `deepseek/...`, etc.) are checked first, skipping aggregator/router
 *   prefixes (`openrouter/`, `omniroute/`, `litellm/`, `bedrock/`, `azure/`).
 * - Model name tokens (`claude`/`sonnet`/`opus`/`haiku`, `gpt`/`o1`/`o3`/`o4`/`codex`,
 *   `gemini`/`gemma`, `deepseek`, `grok`, `qwen`/`qwq`, `llama`, `mistral`/`devstral`/`codestral`,
 *   `glm`/`chatglm`, `kimi`, `minimax`, `command-r`) resolve the family when no
 *   direct vendor prefix is present.
 * - When no model is known, single-vendor CLIs fall back to their vendor
 *   (`claude` -> `anthropic`, `codex` -> `openai`, `agy` -> `google`);
 *   multi-provider CLIs and custom providers without a matching model return
 *   `'unknown'` (or a normalized custom token for unrecognized custom-provider
 *   models so they are not falsely collapsed into `'anthropic'`).
 */
export function inferModelFamily(agentId: string, model?: string | null): string {
  const normalizedAgent = agentId.trim().toLowerCase();
  const rawModel = (model ?? '').trim().toLowerCase();

  if (rawModel) {
    const byModel = inferFamilyFromModelString(rawModel);
    if (byModel !== null) return byModel;

    // A custom Claude provider running an unrecognized model name (e.g. a local
    // fine-tune) must never default to 'anthropic'. Key on its leading model
    // token so two identical custom models still compare as the same family,
    // while differing from stock Anthropic Claude.
    if (isCustomClaudeProviderId(normalizedAgent)) {
      const stripped = stripRouterPrefixes(rawModel);
      const token = stripped.split(/[\s/:_-]+/).find((s) => s.length > 0);
      return token ? `custom:${token}` : 'unknown';
    }
  }

  if (isCustomClaudeProviderId(normalizedAgent)) {
    return 'unknown';
  }
  if (normalizedAgent === 'claude') return 'anthropic';
  if (normalizedAgent === 'codex') return 'openai';
  if (normalizedAgent === 'agy') return 'google';
  return 'unknown';
}

const ROUTER_PREFIXES = new Set([
  'openrouter',
  'omniroute',
  'litellm',
  'bedrock',
  'aws',
  'azure',
  'together',
  'fireworks',
  'groq',
  'cerebras',
  'novita',
  'siliconflow',
  'deepinfra',
  'perplexity',
  'nvidia',
  'huggingface',
  'hf',
  'ollama',
  'vllm',
  'lmstudio',
  'models',
]);

function stripRouterPrefixes(raw: string): string {
  let current = raw;
  for (let i = 0; i < 3; i++) {
    const slash = current.indexOf('/');
    if (slash <= 0) break;
    const head = current.slice(0, slash);
    if (ROUTER_PREFIXES.has(head)) {
      current = current.slice(slash + 1);
    } else {
      break;
    }
  }
  return current;
}

const VENDOR_PREFIX_MAP: ReadonlyArray<[string, string]> = [
  ['anthropic', 'anthropic'],
  ['openai', 'openai'],
  ['google', 'google'],
  ['google-vertex', 'google'],
  ['vertex', 'google'],
  ['gemini', 'google'],
  ['deepseek', 'deepseek'],
  ['xai', 'xai'],
  ['x-ai', 'xai'],
  ['qwen', 'qwen'],
  ['alibaba', 'qwen'],
  ['dashscope', 'qwen'],
  ['meta', 'meta'],
  ['meta-llama', 'meta'],
  ['mistral', 'mistral'],
  ['mistralai', 'mistral'],
  ['zhipu', 'zhipu'],
  ['zhipuai', 'zhipu'],
  ['zai', 'zhipu'],
  ['glm', 'zhipu'],
  ['moonshot', 'moonshot'],
  ['moonshotai', 'moonshot'],
  ['kimi', 'moonshot'],
  ['minimax', 'minimax'],
  ['cohere', 'cohere'],
];

function inferFamilyFromModelString(rawModel: string): string | null {
  const cleaned = stripRouterPrefixes(rawModel);

  const slash = cleaned.indexOf('/');
  if (slash > 0) {
    const prefix = cleaned.slice(0, slash);
    const mapped = VENDOR_PREFIX_MAP.find(([k]) => k === prefix)?.[1];
    if (mapped) return mapped;
  }

  // Check model name patterns (inspecting after any remaining provider slash too).
  const tail = slash > 0 ? cleaned.slice(slash + 1) : cleaned;
  // Normalize separators to spaces for clean word-boundary matching.
  const tokens = ` ${tail.replace(/[^a-z0-9]+/g, ' ')} `;

  if (/\s(claude|sonnet|opus|haiku)\s/.test(tokens)) return 'anthropic';
  if (/\s(gpt|chatgpt|codex|o1|o3|o4)\s/.test(tokens)) return 'openai';
  if (/\s(gemini|gemma|palm)\s/.test(tokens)) return 'google';
  if (/\sdeepseek\s/.test(tokens)) return 'deepseek';
  if (/\sgrok\s/.test(tokens)) return 'xai';
  if (/\s(qwen|qwq)\s/.test(tokens)) return 'qwen';
  if (/\s(llama|codellama)\s/.test(tokens)) return 'meta';
  if (/\s(mistral|mixtral|codestral|devstral|pixtral)\s/.test(tokens)) return 'mistral';
  if (/\s(glm|chatglm)\s/.test(tokens)) return 'zhipu';
  if (/\s(kimi|moonshot)\s/.test(tokens)) return 'moonshot';
  if (/\sminimax\s/.test(tokens)) return 'minimax';
  if (/\scommand r\s/.test(tokens) || /\scommandr\s/.test(tokens)) return 'cohere';

  // Compact names without separators (e.g. `claude3`, `gpt4o`, `gpt5`, `gemini2`, `qwen3`, `glm5`, `llama3`).
  if (/(?:^|\s)(?:claude\d|sonnet\d|opus\d|haiku\d)/.test(tokens)) return 'anthropic';
  if (/(?:^|\s)(?:gpt\d|o[134](?:mini|pro|high)?(?:\s|$))/.test(tokens)) return 'openai';
  if (/(?:^|\s)(?:gemini\d|gemma\d)/.test(tokens)) return 'google';
  if (/(?:^|\s)(?:qwen\d|qwq\d)/.test(tokens)) return 'qwen';
  if (/(?:^|\s)(?:llama\d|glm\d|grok\d|kimi\d)/.test(tokens)) {
    if (/(?:^|\s)llama\d/.test(tokens)) return 'meta';
    if (/(?:^|\s)glm\d/.test(tokens)) return 'zhipu';
    if (/(?:^|\s)grok\d/.test(tokens)) return 'xai';
    return 'moonshot';
  }

  return null;
}

/**
 * Pick the reviewer for a review loop (PA-198):
 * - First entry in `reviewers` whose inferred model family differs from the
 *   worker's family (and is not `'unknown'` when worker is `'unknown'`).
 * - If no entry has a different family, falls back to the first entry and
 *   marks `sameFamily: true` with the exact required bold warning line.
 * - Returns `null` only if `reviewers` is empty.
 */
export function selectReviewLoopReviewer(
  worker: ReviewLoopParticipant,
  reviewers: readonly ReviewLoopParticipant[],
): SelectedReviewLoopReviewer | null {
  if (reviewers.length === 0) return null;

  const workerEffModel = worker.effectiveModel ?? worker.model ?? null;
  const workerFamily = inferModelFamily(worker.agent, workerEffModel);
  const workerLabel = formatAgentModelLabel(worker.agent, worker.model ?? workerEffModel);

  const candidates = reviewers.map((r) => {
    const effModel = r.effectiveModel ?? r.model ?? null;
    const family = inferModelFamily(r.agent, effModel);
    return {
      agent: r.agent,
      model: r.model ?? null,
      effectiveModel: effModel,
      family,
    };
  });

  const different = candidates.find(
    (c) => c.family !== workerFamily && !(c.family === 'unknown' && workerFamily === 'unknown'),
  );
  if (different) {
    return {
      agent: different.agent,
      model: different.model,
      effectiveModel: different.effectiveModel,
      family: different.family,
      workerFamily,
      sameFamily: false,
      sameFamilyWarning: null,
    };
  }

  const fallback = candidates[0]!;
  const reviewerLabel = formatAgentModelLabel(fallback.agent, fallback.model ?? fallback.effectiveModel);
  return {
    agent: fallback.agent,
    model: fallback.model,
    effectiveModel: fallback.effectiveModel,
    family: fallback.family,
    workerFamily,
    sameFamily: true,
    sameFamilyWarning: sameModelFamilyWarning(reviewerLabel, workerLabel),
  };
}

/**
 * Pick one epic-wide reviewer across all child workers that ran in an epic
 * (PA-200), applying PA-198's cross-family rule and bold-warning fallback:
 * - First entry in `reviewers` whose inferred model family differs from EVERY
 *   participating worker's family (and is not `'unknown'` when any worker is
 *   `'unknown'`).
 * - If no entry differs from all workers, falls back to the first entry and
 *   marks `sameFamily: true` with the bold warning naming the matching
 *   worker(s).
 * - Returns `null` only if `reviewers` is empty.
 */
export function selectEpicReviewer(
  workers: readonly ReviewLoopParticipant[],
  reviewers: readonly ReviewLoopParticipant[],
): SelectedReviewLoopReviewer | null {
  if (reviewers.length === 0) return null;
  if (workers.length === 1) {
    return selectReviewLoopReviewer(workers[0]!, reviewers);
  }

  const resolvedWorkers = workers.map((w) => {
    const effModel = w.effectiveModel ?? w.model ?? null;
    const family = inferModelFamily(w.agent, effModel);
    const label = formatAgentModelLabel(w.agent, w.model ?? effModel);
    return { family, label };
  });
  const workerFamilies = new Set(resolvedWorkers.map((w) => w.family));
  const combinedWorkerFamily =
    workerFamilies.size === 0 ? 'unknown' : [...workerFamilies].join('+');

  const candidates = reviewers.map((r) => {
    const effModel = r.effectiveModel ?? r.model ?? null;
    const family = inferModelFamily(r.agent, effModel);
    return {
      agent: r.agent,
      model: r.model ?? null,
      effectiveModel: effModel,
      family,
    };
  });

  const different = candidates.find(
    (c) =>
      !workerFamilies.has(c.family) &&
      !(c.family === 'unknown' && workerFamilies.has('unknown')),
  );
  if (different) {
    return {
      agent: different.agent,
      model: different.model,
      effectiveModel: different.effectiveModel,
      family: different.family,
      workerFamily: combinedWorkerFamily,
      sameFamily: false,
      sameFamilyWarning: null,
    };
  }

  const fallback = candidates[0]!;
  const reviewerLabel = formatAgentModelLabel(
    fallback.agent,
    fallback.model ?? fallback.effectiveModel,
  );
  const matchingLabels = [
    ...new Set(
      resolvedWorkers
        .filter((w) => w.family === fallback.family)
        .map((w) => w.label),
    ),
  ];
  const workerLabels =
    matchingLabels.length > 0
      ? matchingLabels.join(', ')
      : [...new Set(resolvedWorkers.map((w) => w.label))].join(', ') || 'worker';
  return {
    agent: fallback.agent,
    model: fallback.model,
    effectiveModel: fallback.effectiveModel,
    family: fallback.family,
    workerFamily: combinedWorkerFamily,
    sameFamily: true,
    sameFamilyWarning: sameModelFamilyWarning(reviewerLabel, workerLabels),
  };
}
