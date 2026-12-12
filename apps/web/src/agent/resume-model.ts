import type { AgentInfo, EffortLevel, ModelInfo } from '@pocketagent/protocol';
import { findMatchingModel, resolveCurrentModel } from './transcript.js';

export interface ResumeModelStateInput {
  /** Live sessions read model/effort directly from the running transcript stream. */
  alive: boolean;
  /** True only for stopped/exited sessions that have a resumable conversation id. */
  canResume: boolean;
  /** The agent id the stopped session originally ran on. */
  sessionAgent: string | null;
  /** The target agent picked via "Continue as -> Change", or null if unchanged. */
  resumeAgent: string | null;
  /** Model picked in the prompt bar while stopped (`null` = not overridden). */
  resumeModelOverride: string | null;
  /** Effort picked in the prompt bar while stopped (`undefined` = not overridden). */
  resumeEffortOverride: EffortLevel | null | undefined;
  /** Agent roster from `GET /api/agents`. */
  agents: readonly AgentInfo[];
  /** Stopped/live session transcript model catalog and state. */
  transcriptModels: readonly ModelInfo[];
  transcriptModel: string | null;
  transcriptEffort: EffortLevel | null;
}

export interface EffectiveResumeModelState {
  /** True when continuing a stopped session on a different agent than it originally ran on. */
  switchingResumeAgent: boolean;
  /** Model catalog to display in the prompt bar picker and `/model` sheet. */
  models: ModelInfo[];
  /** Model currently highlighted in the prompt bar (`null` = target agent's own default). */
  model: string | null;
  /** Effort currently displayed in the prompt bar (`null` = default). */
  effort: EffortLevel | null;
  /** Model value to include in `POST /api/sessions` / `continueQueuedPrompt` (`undefined` = omit). */
  resumeModelForRequest: string | undefined;
  /** Effort value to include in `POST /api/sessions` / `continueQueuedPrompt` (`undefined` = omit). */
  resumeEffortForRequest: EffortLevel | null | undefined;
}

function modelsForAgentInfo(agent: AgentInfo | null | undefined): ModelInfo[] {
  if (!agent) return [];
  return agent.staticModels.length > 0 ? [...agent.staticModels] : [...agent.cachedModels];
}

function clampEffortForModel(
  effort: EffortLevel | null | undefined,
  modelInfo: ModelInfo | null,
): EffortLevel | null {
  if (!modelInfo?.supportsEffort) return null;
  if (effort === undefined || effort === null) return null;
  if (effort === 'off') return 'off';
  if (
    modelInfo.supportedEffortLevels.length === 0 ||
    modelInfo.supportedEffortLevels.includes(effort)
  ) {
    return effort;
  }
  return null;
}

/**
 * Computes the prompt bar's effective model catalog, selected model, effort,
 * and outgoing resume payload for a session pane.
 *
 * When a stopped session's "Continue as" target is switched to a different
 * provider (e.g. stock `claude` <-> `custom-claude:*`), this swaps the picker
 * over to the target agent's catalog and configured/cached default model, and
 * never carries the old agent's model id across providers (which would make
 * the first turn fail with an unknown-model error).
 */
export function resolveResumeModelState(input: ResumeModelStateInput): EffectiveResumeModelState {
  const switchingResumeAgent =
    !input.alive &&
    input.canResume &&
    Boolean(input.resumeAgent && input.sessionAgent && input.resumeAgent !== input.sessionAgent);

  if (input.alive || !input.canResume) {
    return {
      switchingResumeAgent: false,
      models: [...input.transcriptModels],
      model: input.transcriptModel,
      effort: input.transcriptEffort,
      resumeModelForRequest: input.transcriptModel ?? undefined,
      resumeEffortForRequest: input.transcriptEffort,
    };
  }

  if (switchingResumeAgent) {
    const targetAgent = input.agents.find((a) => a.id === input.resumeAgent) ?? null;
    const models = modelsForAgentInfo(targetAgent);
    const validOverride =
      input.resumeModelOverride &&
      (models.length === 0 || findMatchingModel(models, input.resumeModelOverride) !== null)
        ? input.resumeModelOverride
        : null;
    const resolved =
      validOverride !== null
        ? resolveCurrentModel(models, validOverride)
        : resolveCurrentModel(models, targetAgent?.defaultModel ?? null);
    const model = validOverride ?? resolved?.value ?? targetAgent?.defaultModel ?? null;
    const modelInfo = resolveCurrentModel(models, model);
    const rawEffort =
      input.resumeEffortOverride !== undefined
        ? input.resumeEffortOverride
        : (targetAgent?.defaultEffort ?? null);
    const effort = clampEffortForModel(rawEffort, modelInfo);
    const resumeEffortForRequest = !modelInfo?.supportsEffort
      ? undefined
      : input.resumeEffortOverride !== undefined
        ? effort
        : effort !== null
          ? effort
          : undefined;
    return {
      switchingResumeAgent: true,
      models,
      model,
      effort,
      resumeModelForRequest: model ?? undefined,
      resumeEffortForRequest,
    };
  }

  // Stopped session continuing on the same agent: allow local prompt-bar model
  // and effort changes to take effect on resume, and prefer an adapter's live
  // staticModels catalog (custom Claude providers) when available.
  const currentAgent = input.agents.find((a) => a.id === input.sessionAgent) ?? null;
  const models =
    currentAgent && currentAgent.staticModels.length > 0
      ? [...currentAgent.staticModels]
      : input.transcriptModels.length > 0
        ? [...input.transcriptModels]
        : modelsForAgentInfo(currentAgent);

  const candidateModel = input.resumeModelOverride ?? input.transcriptModel;
  const validModel =
    candidateModel &&
    (!currentAgent?.staticModels.length || findMatchingModel(models, candidateModel) !== null)
      ? candidateModel
      : currentAgent?.staticModels.length
        ? (resolveCurrentModel(models, currentAgent.defaultModel)?.value ?? currentAgent.defaultModel ?? null)
        : candidateModel;
  const modelInfo = resolveCurrentModel(models, validModel);
  const rawEffort =
    input.resumeEffortOverride !== undefined ? input.resumeEffortOverride : input.transcriptEffort;
  const effort = modelInfo ? clampEffortForModel(rawEffort, modelInfo) : (rawEffort ?? null);
  const resumeEffortForRequest =
    input.resumeEffortOverride !== undefined
      ? effort
      : input.transcriptEffort !== null
        ? effort
        : undefined;

  return {
    switchingResumeAgent: false,
    models,
    model: validModel,
    effort,
    resumeModelForRequest: validModel ?? undefined,
    resumeEffortForRequest,
  };
}
