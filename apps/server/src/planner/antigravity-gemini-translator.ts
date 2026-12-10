/**
 * OpenAI Chat Completions <-> Google Cloud Code Assist (`v1internal:streamGenerateContent?alt=sse`)
 * request and SSE stream translator for Pocket Agent's `antigravity-oauth` provider (PA-151).
 *
 * Generic Gemini wire helpers (schema cleaning, thought-signature LRU cache,
 * contents/function-declaration conversion, retry-info parsing, and SSE stream
 * parsing) live in `gemini-common.ts` and are shared with `gemini-api.ts`.
 *
 * Ported from OmniRoute (MIT License, Copyright (c) 2026 diegosouzapw).
 */

import { randomUUID } from 'node:crypto';
import type { PlannerChatMessage, PlannerLlmStreamOptions } from './llm-client.js';
import {
  GeminiSseParser,
  SKIP_THOUGHT_SIGNATURE_SENTINEL,
  buildGeminiContents,
  buildGeminiFunctionDeclarations,
  cleanJSONSchemaForGemini,
  clearGeminiThoughtSignatureCacheForTests,
  lookupGeminiThoughtSignature,
  parseGeminiRetryResetInfo,
  rememberGeminiThoughtSignature,
  sanitizeToolNameForGemini,
  type GeminiContent,
  type GeminiPart,
} from './gemini-common.js';

export {
  SKIP_THOUGHT_SIGNATURE_SENTINEL,
  sanitizeToolNameForGemini,
  type GeminiContent,
  type GeminiPart,
};

export const rememberAntigravityThoughtSignature = rememberGeminiThoughtSignature;
export const lookupAntigravityThoughtSignature = lookupGeminiThoughtSignature;
export const clearAntigravityThoughtSignatureCacheForTests = clearGeminiThoughtSignatureCacheForTests;
export const cleanJSONSchemaForAntigravity = cleanJSONSchemaForGemini;
export const parseAntigravityRetryResetInfo = parseGeminiRetryResetInfo;

/**
 * Fallback Antigravity CLI version when `agy --version` cannot be inspected on
 * the host. Kept in one place per PA-151.
 */
export const DEFAULT_ANTIGRAVITY_CLI_VERSION = '1.3.5';

/**
 * Short default Antigravity `systemInstruction` sent in the `v1internal`
 * envelope. Per PA-151 and OmniRoute (`open-sse/executors/antigravity.ts`),
 * large caller system instructions or competing provider identity lines inside
 * `systemInstruction` can trigger upstream 429s or classifier rejections, so
 * Pocket Agent sends this short header in `systemInstruction` and moves the
 * caller's system prompt into user-turn text.
 */
export const ANTIGRAVITY_DEFAULT_SYSTEM =
  'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\n' +
  'You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\n' +
  '**Absolute paths only**\n' +
  '**Proactiveness**';

/**
 * Strips competing identity assertions (e.g. "You are Claude, built by Anthropic")
 * that can cause Code Assist's upstream safety/routing filter to reject the prompt.
 */
export function sanitizeCompetingIdentity(text: string): string {
  if (!text) return '';
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (/^you are claude\b/i.test(trimmed)) return false;
      if (/\banthropic'?s official cli\b/i.test(trimmed)) return false;
      return true;
    })
    .join('\n')
    .trim();
}

const ANTIGRAVITY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-3-pro-preview': 'gemini-3.1-pro-high',
  'gemini-3-pro-high': 'gemini-3.1-pro-high',
  'gemini-3-pro-low': 'gemini-3.1-pro-low',
  'gemini-3-flash-preview': 'gemini-3-flash',
  'claude-sonnet-4-6-thinking': 'claude-sonnet-4-6',
  'claude-opus-4-6': 'claude-opus-4-6-thinking',
  'claude-opus-4-5': 'claude-opus-4-6-thinking',
  'claude-opus-4-5-thinking': 'claude-opus-4-6-thinking',
  'claude-sonnet-4-5': 'claude-sonnet-4-6',
  'claude-sonnet-4-5-thinking': 'claude-sonnet-4-6',
  'gpt-oss-120b': 'gpt-oss-120b-medium',
};

export type AntigravityEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high';

const EFFORT_SUFFIXES: Readonly<Record<string, AntigravityEffortLevel>> = {
  '-none': 'none',
  '-minimal': 'minimal',
  '-low': 'low',
  '-medium': 'medium',
  '-high': 'high',
  '-xhigh': 'high',
  '-max': 'high',
};

/**
 * Models where `-high` / `-low` / `-medium` is part of the actual upstream Code Assist
 * model ID rather than a client-side synthetic suffix to strip.
 */
const NATIVE_TIERED_MODEL_PREFIXES = [
  'gemini-3.7-flash-',
  'gemini-3.1-pro-',
  'gemini-3-pro-',
  'fable-5.1-',
  'gpt-oss-120b-',
];

export function resolveAntigravityUpstreamModel(
  rawModel: string,
  explicitEffort?: string | null,
): {
  upstreamModel: string;
  effort: AntigravityEffortLevel | null;
} {
  const trimmed = rawModel.trim().replace(/^antigravity\//i, '');
  const lower = trimmed.toLowerCase();

  if (ANTIGRAVITY_MODEL_ALIASES[lower]) {
    const mapped = ANTIGRAVITY_MODEL_ALIASES[lower]!;
    return {
      upstreamModel: mapped,
      effort: normalizeAntigravityEffort(explicitEffort),
    };
  }

  const isNativeTiered = NATIVE_TIERED_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix));
  if (!isNativeTiered) {
    for (const [suffix, effort] of Object.entries(EFFORT_SUFFIXES)) {
      if (lower.endsWith(suffix) && trimmed.length > suffix.length) {
        const base = trimmed.slice(0, trimmed.length - suffix.length);
        const baseAlias = ANTIGRAVITY_MODEL_ALIASES[base.toLowerCase()] ?? base;
        return {
          upstreamModel: baseAlias,
          effort: normalizeAntigravityEffort(explicitEffort) ?? effort,
        };
      }
    }
  }

  return {
    upstreamModel: trimmed,
    effort: normalizeAntigravityEffort(explicitEffort),
  };
}

export function normalizeAntigravityEffort(raw: string | null | undefined): AntigravityEffortLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'off' || lower === 'none') return 'none';
  if (lower === 'minimal') return 'minimal';
  if (lower === 'low') return 'low';
  if (lower === 'medium') return 'medium';
  if (lower === 'high' || lower === 'xhigh' || lower === 'max' || lower === 'ultra') return 'high';
  return null;
}

export function isAntigravityThinkingModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower === 'auto' ||
    lower.includes('thinking') ||
    lower.startsWith('gemini-2.5-') ||
    lower.startsWith('gemini-3') ||
    lower.startsWith('fable-') ||
    lower.startsWith('opus-') ||
    lower.startsWith('claude-sonnet-4-6') ||
    lower.startsWith('claude-opus-')
  );
}

const THINKING_BUDGETS: Readonly<Record<AntigravityEffortLevel, number>> = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 24576,
};

export interface AntigravityGeminiEnvelope {
  project: string;
  model: string;
  userAgent: 'antigravity';
  requestType: 'agent';
  requestId: string;
  request: {
    contents: GeminiContent[];
    systemInstruction: {
      role: 'user';
      parts: Array<{ text: string }>;
    };
    tools?: Array<{
      functionDeclarations: Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
      }>;
    }>;
    toolConfig?: {
      functionCallingConfig: {
        mode: 'AUTO' | 'NONE';
      };
    };
    generationConfig?: Record<string, unknown>;
    sessionId?: string;
  };
}

export interface BuiltAntigravityRequest {
  envelope: AntigravityGeminiEnvelope;
  /** Maps sanitized Gemini tool names back to Pocket Agent's original tool names. */
  toolNameMap: ReadonlyMap<string, string>;
}

/**
 * Converts Pocket Agent's OpenAI-shaped `PlannerChatMessage[]` and tool schemas
 * into Google Cloud Code Assist's `v1internal:streamGenerateContent` request envelope.
 */
export function buildAntigravityGeminiRequest(params: {
  project: string;
  model: string;
  messages: PlannerChatMessage[];
  tools?: unknown[];
  options?: PlannerLlmStreamOptions;
}): BuiltAntigravityRequest {
  const { upstreamModel, effort } = resolveAntigravityUpstreamModel(params.model, params.options?.effort);

  const { functionDeclarations, toolNameMap, reverseToolNameMap } = buildGeminiFunctionDeclarations(
    params.tools,
  );

  // Collect any `role: 'system'` messages still present in `messages` (e.g. from
  // `test()`, `compactChat()`, or direct callers) so they can be prepended to the
  // first `user` turn. `PlannerChatService.buildTurnContext` already places the
  // stable system prefix into the first user message for `antigravity-oauth` turns.
  const { systemChunks: residualSystemChunks, contents } = buildGeminiContents({
    messages: params.messages,
    reverseToolNameMap,
    sanitizeSystemText: sanitizeCompetingIdentity,
  });

  // Ensure the conversation starts with a `user` turn.
  if (contents.length === 0 || contents[0]!.role !== 'user') {
    contents.unshift({
      role: 'user',
      parts: [{ text: residualSystemChunks.length > 0 ? residualSystemChunks.join('\n\n') : '.' }],
    });
    residualSystemChunks.length = 0;
  }

  // Prepend any residual system messages to the first user message's first text part.
  if (residualSystemChunks.length > 0) {
    const systemPrefix = residualSystemChunks.join('\n\n');
    const firstTurn = contents[0]!;
    const firstPart = firstTurn.parts[0];
    if (firstPart && typeof firstPart.text === 'string' && !firstPart.functionResponse) {
      firstPart.text = firstPart.text ? `${systemPrefix}\n\n${firstPart.text}` : systemPrefix;
    } else {
      firstTurn.parts.unshift({ text: systemPrefix });
    }
  }

  // Ensure every turn has at least one non-empty part.
  for (const turn of contents) {
    if (turn.parts.length === 0) {
      turn.parts.push({ text: '.' });
    }
  }

  // Thinking models reject a conversation ending on a `model` turn when no thought block is attached.
  if (
    contents.length > 1 &&
    contents[contents.length - 1]!.role === 'model' &&
    isAntigravityThinkingModel(upstreamModel)
  ) {
    contents.pop();
  }

  const generationConfig: Record<string, unknown> = {};
  const maxOutputTokens =
    typeof params.options?.maxTokens === 'number' && params.options.maxTokens > 0
      ? params.options.maxTokens
      : 32000;
  generationConfig.maxOutputTokens = maxOutputTokens;

  if (effort !== null && isAntigravityThinkingModel(upstreamModel)) {
    const lowerModel = upstreamModel.toLowerCase();
    const isGemini3 = lowerModel.startsWith('gemini-3');
    if (effort === 'none') {
      if (!lowerModel.includes('thinking') && !lowerModel.startsWith('opus-')) {
        generationConfig.thinkingConfig = {
          includeThoughts: false,
          thinkingBudget: 0,
        };
      }
    } else if (isGemini3) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingLevel: effort === 'minimal' ? 'LOW' : effort.toUpperCase(),
      };
    } else {
      const budget = Math.min(THINKING_BUDGETS[effort] ?? 8192, Math.max(1024, maxOutputTokens - 1024));
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: budget,
      };
    }
  } else if (params.options?.thinking === true && isAntigravityThinkingModel(upstreamModel)) {
    const lowerModel = upstreamModel.toLowerCase();
    if (!lowerModel.startsWith('gemini-3')) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: 8192,
      };
    }
  }

  const sessionId = params.options?.chatId || `session-${randomUUID()}`;

  const envelope: AntigravityGeminiEnvelope = {
    project: params.project,
    model: upstreamModel,
    userAgent: 'antigravity',
    requestType: 'agent',
    requestId: `agent-${randomUUID()}`,
    request: {
      contents,
      systemInstruction: {
        role: 'user',
        parts: [{ text: ANTIGRAVITY_DEFAULT_SYSTEM }],
      },
      ...(functionDeclarations.length > 0
        ? {
            tools: [{ functionDeclarations }],
            toolConfig: {
              functionCallingConfig: {
                mode: params.options?.forbidToolCalls ? 'NONE' : 'AUTO',
              },
            },
          }
        : {}),
      generationConfig,
      sessionId,
    },
  };

  return { envelope, toolNameMap };
}

/**
 * Incremental SSE parser for Google Cloud Code Assist `v1internal:streamGenerateContent?alt=sse`.
 */
export class AntigravityGeminiSseParser extends GeminiSseParser {
  constructor(toolNameMap?: ReadonlyMap<string, string>) {
    super(toolNameMap, (status, bodyText) => formatAntigravityErrorMessage(status, bodyText));
  }
}

/**
 * Formats an upstream Antigravity error response into a clear operator-facing
 * error message, surfacing region restrictions and quota reset windows explicitly.
 */
export function formatAntigravityErrorMessage(
  status: number,
  bodyText: string,
  headers?: Headers,
): string {
  let rawMessage = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<
      string,
      unknown
    >;
    if (typeof err.message === 'string' && err.message.trim()) {
      rawMessage = err.message.trim();
    }
  } catch {
    // Keep raw text.
  }

  if (
    /user location is not supported for the api use/i.test(rawMessage) ||
    /location_not_supported/i.test(bodyText)
  ) {
    return `Antigravity Code Assist API error (${status}): User location is not supported for the API use (region restriction).`;
  }

  if (status === 429) {
    const { resetLabel } = parseGeminiRetryResetInfo(bodyText, headers);
    if (resetLabel) {
      if (rawMessage.toLowerCase().includes('reset')) {
        return `Antigravity quota exhausted (429): ${rawMessage}`;
      }
      return `Antigravity quota exhausted (429): ${rawMessage} (quota resets in ${resetLabel}).`;
    }
    return `Antigravity rate limit / quota exhausted (429): ${rawMessage || 'Too Many Requests'}`;
  }

  return `Antigravity Code Assist API error (${status}): ${rawMessage.slice(0, 500) || `HTTP ${status}`}`;
}
