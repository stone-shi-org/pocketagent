/**
 * Shared Gemini wire-format request, JSON Schema cleaning, tool-call
 * (`thoughtSignature`), multimodal `inlineData`, retry-info parsing, and SSE
 * stream-parsing helpers shared by both:
 * - `GeminiApiPlannerProvider` (`gemini-api.ts`, Google AI Studio `v1beta`)
 * - `AntigravityOAuthPlannerProvider` (`antigravity-gemini-translator.ts`, Code Assist `v1internal`)
 *
 * Schema cleaning and SSE translation originally ported from OmniRoute
 * (MIT License, Copyright (c) 2026 diegosouzapw).
 */

import { randomUUID } from 'node:crypto';
import { isContextOverflowMessage, isQuotaMessage, isRetryableStatus } from './llm-errors.js';
import {
  PlannerLlmError,
  type PlannerChatMessage,
  type PlannerLlmCompletion,
  type PlannerLlmStreamEvent,
  type PlannerLlmToolCall,
  type PlannerLlmUsage,
  type PlannerTextContentPart,
  type PlannerUserContentPart,
} from './llm-client.js';

/**
 * Last-resort fallback sentinel when a historical `tool_use` event in the
 * transcript (for example from a turn that ran on another provider before switching
 * models) lacks a recorded Gemini `thoughtSignature`. Normal Gemini / Antigravity
 * tool turns record and replay the real `thoughtSignature` on `ToolUseEvent.thoughtSignature`.
 */
export const SKIP_THOUGHT_SIGNATURE_SENTINEL = 'skip_thought_signature_validator';

const MAX_THOUGHT_SIGNATURES = 1000;
const thoughtSignatureCache = new Map<string, string>();

export function rememberGeminiThoughtSignature(toolCallId: string, signature: string): void {
  if (!toolCallId || !signature) return;
  if (thoughtSignatureCache.has(toolCallId)) {
    thoughtSignatureCache.delete(toolCallId);
  } else if (thoughtSignatureCache.size >= MAX_THOUGHT_SIGNATURES) {
    const oldest = thoughtSignatureCache.keys().next().value;
    if (oldest !== undefined) thoughtSignatureCache.delete(oldest);
  }
  thoughtSignatureCache.set(toolCallId, signature);
}

export function lookupGeminiThoughtSignature(toolCallId: string): string | undefined {
  const sig = thoughtSignatureCache.get(toolCallId);
  if (sig !== undefined) {
    thoughtSignatureCache.delete(toolCallId);
    thoughtSignatureCache.set(toolCallId, sig);
  }
  return sig;
}

export function clearGeminiThoughtSignatureCacheForTests(): void {
  thoughtSignatureCache.clear();
}

/**
 * Sanitizes a tool name to satisfy Gemini's `functionDeclarations[].name` grammar:
 * must start with a letter or underscore, contain only `[a-zA-Z0-9_.\-:]`, and be
 * at most 64 characters long.
 */
export function sanitizeToolNameForGemini(name: string): string {
  if (!name) return 'tool_unnamed';
  let clean = name.replace(/[^a-zA-Z0-9_.\-:]/g, '_');
  if (!/^[a-zA-Z_]/.test(clean)) {
    clean = `t_${clean}`;
  }
  if (clean.length > 64) {
    clean = clean.slice(0, 64);
  }
  return clean;
}

const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'const',
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'pattern',
  'optional',
  'title',
  'examples',
  'default',
  'format',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'contentMediaType',
  'contentEncoding',
  'if',
  'then',
  'else',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'dependencies',
  'dependentSchemas',
  'dependentRequired',
  'unevaluatedProperties',
  'unevaluatedItems',
  'readOnly',
  'writeOnly',
  'deprecated',
]);

/**
 * Cleans an arbitrary JSON Schema for Gemini / Code Assist tool declarations:
 * - Inlines local `$ref` pointers against `$defs` / `definitions`
 * - Flattens `anyOf` / `oneOf` into the primary non-null branch (`nullable: true`)
 * - Converts `const` into single-element `enum`
 * - Converts `type: ['string', 'null']` into `type: 'string', nullable: true`
 * - Removes unsupported validation keywords (`additionalProperties`, `format`, `default`, `minLength`, etc.)
 * - Ensures `OBJECT` schemas have at least one property (`_` placeholder when empty)
 * - Ensures `ARRAY` schemas always carry `items`
 *
 * Pocket Agent still validates tool arguments server-side before executing any
 * tool, so relaxing schema constraints for the upstream wire format loses nothing.
 */
export function cleanJSONSchemaForGemini(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return {
      type: 'object',
      properties: {
        _: { type: 'boolean', description: 'Placeholder property (unused)' },
      },
    };
  }

  let cloned: Record<string, unknown>;
  try {
    cloned = structuredClone(schema as Record<string, unknown>);
  } catch {
    cloned = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  }

  const defs: Record<string, unknown> = {
    ...(cloned.$defs && typeof cloned.$defs === 'object' ? (cloned.$defs as Record<string, unknown>) : {}),
    ...(cloned.definitions && typeof cloned.definitions === 'object'
      ? (cloned.definitions as Record<string, unknown>)
      : {}),
  };

  function resolveRef(ref: string): Record<string, unknown> | null {
    const prefixes = ['#/$defs/', '#/definitions/'];
    for (const prefix of prefixes) {
      if (ref.startsWith(prefix)) {
        const name = ref.slice(prefix.length);
        const target = defs[name];
        if (target && typeof target === 'object' && !Array.isArray(target)) {
          return JSON.parse(JSON.stringify(target)) as Record<string, unknown>;
        }
      }
    }
    return null;
  }

  function cleanNode(node: unknown, seenRefs: Set<string>): unknown {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      return node.map((item) => cleanNode(item, seenRefs));
    }

    let obj = { ...(node as Record<string, unknown>) };

    // 1. Inline $ref when possible.
    if (typeof obj.$ref === 'string') {
      const refStr = obj.$ref;
      delete obj.$ref;
      if (!seenRefs.has(refStr)) {
        const resolved = resolveRef(refStr);
        if (resolved) {
          const nextSeen = new Set(seenRefs);
          nextSeen.add(refStr);
          const cleanedResolved = cleanNode(resolved, nextSeen);
          if (cleanedResolved && typeof cleanedResolved === 'object' && !Array.isArray(cleanedResolved)) {
            obj = { ...(cleanedResolved as Record<string, unknown>), ...obj };
          }
        }
      }
      if (!obj.type) {
        obj.type = 'object';
      }
    }

    // 2. Flatten allOf by merging object branches.
    if (Array.isArray(obj.allOf)) {
      const branches = obj.allOf.map((b) => cleanNode(b, seenRefs));
      delete obj.allOf;
      const mergedProps: Record<string, unknown> = {};
      const mergedReq = new Set<string>();
      for (const b of branches) {
        if (b && typeof b === 'object' && !Array.isArray(b)) {
          const branchObj = b as Record<string, unknown>;
          if (branchObj.type && !obj.type) obj.type = branchObj.type;
          if (branchObj.description && !obj.description) obj.description = branchObj.description;
          if (branchObj.properties && typeof branchObj.properties === 'object') {
            Object.assign(mergedProps, branchObj.properties);
          }
          if (Array.isArray(branchObj.required)) {
            for (const r of branchObj.required) {
              if (typeof r === 'string') mergedReq.add(r);
            }
          }
        }
      }
      if (Object.keys(mergedProps).length > 0) {
        obj.properties = {
          ...mergedProps,
          ...(obj.properties && typeof obj.properties === 'object' ? (obj.properties as Record<string, unknown>) : {}),
        };
      }
      if (mergedReq.size > 0) {
        const existingReq = Array.isArray(obj.required) ? (obj.required as string[]) : [];
        obj.required = Array.from(new Set([...mergedReq, ...existingReq]));
      }
    }

    // 3. Flatten anyOf / oneOf into primary non-null branch (or merged enum if all branches are const/enum).
    for (const unionKey of ['anyOf', 'oneOf'] as const) {
      const unionBranches = obj[unionKey];
      if (Array.isArray(unionBranches) && unionBranches.length > 0) {
        const nonNullBranches = unionBranches.filter((b) => {
          if (!b || typeof b !== 'object') return true;
          const bo = b as Record<string, unknown>;
          return bo.type !== 'null' && bo.const !== null;
        });
        const hadNull = nonNullBranches.length < unionBranches.length;
        const collectedEnums: string[] = [];
        let allConstOrEnum = nonNullBranches.length > 0;
        for (const b of nonNullBranches) {
          if (!b || typeof b !== 'object') {
            allConstOrEnum = false;
            break;
          }
          const bo = b as Record<string, unknown>;
          if (bo.const !== undefined && bo.const !== null) {
            collectedEnums.push(String(bo.const));
          } else if (Array.isArray(bo.enum)) {
            for (const ev of bo.enum) {
              if (ev !== null && ev !== undefined) collectedEnums.push(String(ev));
            }
          } else {
            allConstOrEnum = false;
            break;
          }
        }
        delete obj[unionKey];
        if (allConstOrEnum && collectedEnums.length > 0) {
          obj.type = 'string';
          obj.enum = Array.from(new Set(collectedEnums));
        } else {
          const chosen = nonNullBranches[0] ?? unionBranches[0];
          const cleanedChosen = cleanNode(chosen, seenRefs);
          if (cleanedChosen && typeof cleanedChosen === 'object' && !Array.isArray(cleanedChosen)) {
            const parentDesc = obj.description;
            obj = { ...(cleanedChosen as Record<string, unknown>), ...obj };
            if (parentDesc) obj.description = parentDesc;
          }
        }
        if (hadNull) {
          obj.nullable = true;
        }
      }
    }

    // 4. Convert const -> enum.
    if (obj.const !== undefined && obj.const !== null && !obj.enum) {
      obj.enum = [String(obj.const)];
      if (!obj.type) obj.type = 'string';
    }

    // 5. Convert array type e.g. ['string', 'null'] -> 'string' + nullable.
    if (Array.isArray(obj.type)) {
      const types = obj.type.filter((t): t is string => typeof t === 'string');
      const nonNull = types.filter((t) => t !== 'null');
      obj.type = nonNull[0] ?? 'string';
      if (nonNull.length < types.length) {
        obj.nullable = true;
      }
    }

    // 6. Normalize enum values to strings.
    if (Array.isArray(obj.enum)) {
      const nonNullEnums = obj.enum.filter((v) => v !== null && v !== undefined).map((v) => String(v));
      if (nonNullEnums.length > 0) {
        obj.enum = nonNullEnums;
        if (!obj.type) obj.type = 'string';
      } else {
        delete obj.enum;
      }
    }

    // 7. Strip unsupported keywords.
    for (const key of Object.keys(obj)) {
      if (UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        delete obj[key];
      }
    }

    // 8. Recursively clean properties and items.
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(obj.properties as Record<string, unknown>)) {
        cleanedProps[propKey] = cleanNode(propVal, seenRefs);
      }
      obj.properties = cleanedProps;
      if (!obj.type) {
        obj.type = 'object';
      }
    }

    if (obj.items !== undefined) {
      if (Array.isArray(obj.items)) {
        obj.items = obj.items.length > 0 ? cleanNode(obj.items[0], seenRefs) : { type: 'string' };
      } else if (obj.items && typeof obj.items === 'object') {
        obj.items = cleanNode(obj.items, seenRefs);
      } else {
        obj.items = { type: 'string' };
      }
    }

    if (typeof obj.type === 'string') {
      obj.type = obj.type.toLowerCase();
    }

    // 9. Ensure array schemas have items.
    if (obj.type === 'array') {
      if (!obj.items || typeof obj.items !== 'object' || Object.keys(obj.items as Record<string, unknown>).length === 0) {
        obj.items = { type: 'string' };
      }
    }

    // 10. Ensure object schemas have non-empty properties and valid required list.
    if (obj.type === 'object' || obj.properties !== undefined) {
      obj.type = 'object';
      const props =
        obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
          ? (obj.properties as Record<string, unknown>)
          : {};
      if (Object.keys(props).length === 0) {
        obj.properties = {
          _: {
            type: 'boolean',
            description: 'Placeholder property (unused)',
          },
        };
        delete obj.required;
      } else {
        obj.properties = props;
        if (Array.isArray(obj.required)) {
          const validReq = obj.required.filter(
            (k): k is string => typeof k === 'string' && Object.prototype.hasOwnProperty.call(props, k),
          );
          if (validReq.length > 0) {
            obj.required = validReq;
          } else {
            delete obj.required;
          }
        } else {
          delete obj.required;
        }
      }
    } else {
      delete obj.required;
    }

    if (!obj.type) {
      obj.type = 'string';
    }

    return obj;
  }

  const result = cleanNode(cloned, new Set()) as Record<string, unknown>;
  if (result.type !== 'object') {
    return {
      type: 'object',
      properties: {
        _: { type: 'boolean', description: 'Placeholder property (unused)' },
      },
    };
  }
  return result;
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name: string;
    args: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
  inlineData?: {
    mimeType: string;
    data: string;
  };
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function extractTextFromMessageContent(
  content: string | PlannerTextContentPart[] | PlannerUserContentPart[] | null | undefined,
): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  const chunks: string[] = [];
  for (const part of content) {
    if (part.type === 'text' && part.text) {
      chunks.push(part.text);
    }
  }
  return chunks.join('\n');
}

export function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url.trim());
  if (!match) return null;
  return {
    mimeType: match[1]!.trim() || 'image/png',
    data: match[2]!.trim(),
  };
}

export function convertUserContentToParts(content: string | PlannerUserContentPart[]): GeminiPart[] {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : [];
  }
  const parts: GeminiPart[] = [];
  for (const item of content) {
    if (item.type === 'text') {
      if (item.text) {
        parts.push({ text: item.text });
      }
    } else if (item.type === 'image_url' && item.image_url?.url) {
      const parsed = parseDataUrl(item.image_url.url);
      if (parsed) {
        parts.push({
          inlineData: {
            mimeType: parsed.mimeType,
            data: parsed.data,
          },
        });
      }
    } else if (item.type === 'file' && item.file?.file_data) {
      const parsed = parseDataUrl(item.file.file_data);
      if (parsed) {
        parts.push({
          inlineData: {
            mimeType: parsed.mimeType || 'application/pdf',
            data: parsed.data,
          },
        });
      } else {
        parts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: item.file.file_data,
          },
        });
      }
    }
  }
  return parts;
}

export function buildGeminiFunctionDeclarations(tools?: unknown[]): {
  functionDeclarations: GeminiFunctionDeclaration[];
  toolNameMap: Map<string, string>;
  reverseToolNameMap: Map<string, string>;
} {
  const toolNameMap = new Map<string, string>();
  const reverseToolNameMap = new Map<string, string>();
  const functionDeclarations: GeminiFunctionDeclaration[] = [];

  if (Array.isArray(tools)) {
    for (const rawTool of tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      const fn = (t.type === 'function' && t.function && typeof t.function === 'object'
        ? t.function
        : t) as Record<string, unknown>;
      const originalName = typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!originalName) continue;
      const sanitizedName = sanitizeToolNameForGemini(originalName);
      toolNameMap.set(sanitizedName, originalName);
      reverseToolNameMap.set(originalName, sanitizedName);
      const description = typeof fn.description === 'string' ? fn.description : '';
      const rawSchema = fn.parameters ?? fn.input_schema ?? { type: 'object', properties: {} };
      functionDeclarations.push({
        name: sanitizedName,
        description,
        parameters: cleanJSONSchemaForGemini(rawSchema),
      });
    }
  }

  return { functionDeclarations, toolNameMap, reverseToolNameMap };
}

/**
 * Converts OpenAI-shaped `PlannerChatMessage[]` into merged Gemini `contents`
 * plus collected `systemChunks` (leaving the caller to decide whether system
 * instructions go into native top-level `systemInstruction` or Antigravity's
 * first-user-turn workaround).
 */
export function buildGeminiContents(params: {
  messages: PlannerChatMessage[];
  reverseToolNameMap: ReadonlyMap<string, string>;
  sanitizeSystemText?: (text: string) => string;
}): {
  systemChunks: string[];
  contents: GeminiContent[];
} {
  // Map tool_call_id -> sanitized tool name so `role: 'tool'` results can populate `functionResponse.name`.
  const toolCallIdToName = new Map<string, string>();
  for (const msg of params.messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.id && tc.function?.name) {
          const sanitized =
            params.reverseToolNameMap.get(tc.function.name) ?? sanitizeToolNameForGemini(tc.function.name);
          toolCallIdToName.set(tc.id, sanitized);
        }
      }
    }
  }

  const systemChunks: string[] = [];
  const rawContents: GeminiContent[] = [];

  for (const msg of params.messages) {
    if (msg.role === 'system') {
      const rawText = extractTextFromMessageContent(msg.content);
      const text = params.sanitizeSystemText ? params.sanitizeSystemText(rawText) : rawText.trim();
      if (text) systemChunks.push(text);
      continue;
    }

    if (msg.role === 'user') {
      const parts = convertUserContentToParts(msg.content);
      if (parts.length === 0) {
        parts.push({ text: '' });
      }
      rawContents.push({ role: 'user', parts });
      continue;
    }

    if (msg.role === 'assistant') {
      const parts: GeminiPart[] = [];
      if (typeof msg.content === 'string' && msg.content) {
        parts.push({ text: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let parsedArgs: Record<string, unknown> = {};
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.trim()) {
            try {
              const parsed = JSON.parse(tc.function.arguments) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          }
          const sanitizedName =
            params.reverseToolNameMap.get(tc.function.name) ?? sanitizeToolNameForGemini(tc.function.name);
          const signature =
            tc.thoughtSignature ||
            lookupGeminiThoughtSignature(tc.id) ||
            SKIP_THOUGHT_SIGNATURE_SENTINEL;
          if (tc.thoughtSignature) {
            rememberGeminiThoughtSignature(tc.id, tc.thoughtSignature);
          }
          parts.push({
            thoughtSignature: signature,
            functionCall: {
              id: tc.id,
              name: sanitizedName,
              args: parsedArgs,
            },
          });
        }
      }
      if (parts.length > 0) {
        rawContents.push({ role: 'model', parts });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const resultText = extractTextFromMessageContent(msg.content);
      const toolName = toolCallIdToName.get(msg.tool_call_id) ?? 'tool_response';
      rawContents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: msg.tool_call_id,
              name: toolName,
              response: {
                result: resultText || '(empty output)',
              },
            },
          },
        ],
      });
    }
  }

  // Merge consecutive same-role turns (`user` + `user`, `model` + `model`) as required by Gemini.
  const contents: GeminiContent[] = [];
  for (const turn of rawContents) {
    const prev = contents[contents.length - 1];
    if (prev && prev.role === turn.role) {
      prev.parts.push(...turn.parts);
    } else {
      contents.push({
        role: turn.role,
        parts: [...turn.parts],
      });
    }
  }

  return { systemChunks, contents };
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/**
 * Normalizes Gemini's `usageMetadata` object into `PlannerLlmUsage`, rolling
 * `thoughtsTokenCount` into `completionTokens` (billed as output) and returning
 * `null` when absent or carrying no numeric token counters.
 */
export function parseGeminiUsageMetadata(raw: unknown): PlannerLlmUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const promptTokens = nonNegativeInt(u.promptTokenCount);
  const candidatesTokens = nonNegativeInt(u.candidatesTokenCount);
  const thoughtsTokens = nonNegativeInt(u.thoughtsTokenCount);
  const cachedTokens = nonNegativeInt(u.cachedContentTokenCount);
  if (
    promptTokens === null &&
    candidatesTokens === null &&
    thoughtsTokens === null &&
    cachedTokens === null
  ) {
    return null;
  }
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: (candidatesTokens ?? 0) + (thoughtsTokens ?? 0),
    cacheReadTokens: cachedTokens,
    cacheWriteTokens: null,
  };
}

function parseDurationStringMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const msOnly = /^(\d+(?:\.\d+)?)ms$/i.exec(trimmed);
  if (msOnly) {
    return Math.ceil(Number(msOnly[1]));
  }
  const regex = /(\d+(?:\.\d+)?)(h|m|s)/gi;
  let totalMs = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    matched = true;
    const val = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (unit === 'h') totalMs += val * 3_600_000;
    else if (unit === 'm') totalMs += val * 60_000;
    else if (unit === 's') totalMs += val * 1_000;
  }
  return matched && totalMs > 0 ? Math.ceil(totalMs) : null;
}

/**
 * Extracts a retry/quota reset delay (in ms) from a Google API JSON error body
 * (`RetryInfo.retryDelay`, `quotaResetDelay`, `quotaResetTimeStamp`) or
 * `Retry-After` HTTP header.
 */
export function parseGeminiRetryResetInfo(
  bodyText: string,
  headers?: Headers,
): {
  retryAfterMs: number | null;
  resetLabel: string | null;
} {
  let retryMs: number | null = null;
  let resetLabel: string | null = null;

  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<
      string,
      unknown
    >;
    const details = Array.isArray(err.details) ? err.details : [];
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') continue;
      const d = detail as Record<string, unknown>;
      if (typeof d.retryDelay === 'string') {
        const ms = parseDurationStringMs(d.retryDelay);
        if (ms !== null) retryMs = ms;
        resetLabel = resetLabel ?? d.retryDelay;
      }
      if (d.metadata && typeof d.metadata === 'object') {
        const meta = d.metadata as Record<string, unknown>;
        if (typeof meta.quotaResetDelay === 'string') {
          const ms = parseDurationStringMs(meta.quotaResetDelay);
          if (ms !== null) retryMs = ms;
          resetLabel = meta.quotaResetDelay;
        }
        if (typeof meta.quotaResetTimeStamp === 'string' && meta.quotaResetTimeStamp) {
          const ts = Date.parse(meta.quotaResetTimeStamp);
          if (Number.isFinite(ts)) {
            const delta = Math.max(0, ts - Date.now());
            retryMs = retryMs ?? delta;
            resetLabel = resetLabel ?? meta.quotaResetTimeStamp;
          }
        }
      }
    }
    if (typeof err.message === 'string') {
      const m = /reset after ([\dhms.]+)/i.exec(err.message);
      if (m?.[1]) {
        const ms = parseDurationStringMs(m[1]);
        if (ms !== null) retryMs = retryMs ?? ms;
        resetLabel = resetLabel ?? m[1];
      }
    }
  } catch {
    const m = /reset after ([\dhms.]+)/i.exec(bodyText);
    if (m?.[1]) {
      retryMs = parseDurationStringMs(m[1]);
      resetLabel = m[1];
    }
  }

  if (retryMs === null && headers) {
    const headerVal = headers.get('retry-after');
    if (headerVal) {
      const secs = Number(headerVal);
      if (Number.isFinite(secs) && secs >= 0) {
        retryMs = Math.ceil(secs * 1000);
        resetLabel = resetLabel ?? `${Math.ceil(secs)}s`;
      }
    }
  }

  return { retryAfterMs: retryMs, resetLabel };
}

/**
 * Incremental SSE parser for both native Gemini `v1beta:streamGenerateContent?alt=sse`
 * (top-level `{ candidates, usageMetadata }`) and Antigravity Code Assist
 * `v1internal:streamGenerateContent?alt=sse` (wrapped `{ response: { candidates, usageMetadata } }`).
 */
export class GeminiSseParser {
  private buffer = '';
  private textChunks: string[] = [];
  private reasoningChunks: string[] = [];
  private toolCalls: PlannerLlmToolCall[] = [];
  private usage: PlannerLlmUsage | null = null;
  private upstreamFinishReason: string | null = null;
  private seenChunk = false;
  private readonly toolNameMap: ReadonlyMap<string, string>;
  private readonly formatError: (status: number, bodyText: string) => string;

  constructor(
    toolNameMap?: ReadonlyMap<string, string>,
    formatError?: (status: number, bodyText: string) => string,
  ) {
    this.toolNameMap = toolNameMap ?? new Map();
    this.formatError =
      formatError ??
      ((status, bodyText) => `Gemini API error (${status}): ${bodyText.slice(0, 500)}`);
  }

  get hasSeenChunk(): boolean {
    return this.seenChunk;
  }

  feed(chunk: string): PlannerLlmStreamEvent[] {
    this.buffer += chunk;
    const events: PlannerLlmStreamEvent[] = [];
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.processLine(rawLine, events);
      newlineIdx = this.buffer.indexOf('\n');
    }
    return events;
  }

  finish(): PlannerLlmCompletion {
    if (this.buffer.trim().length > 0) {
      const remaining = this.buffer.replace(/\r$/, '');
      this.buffer = '';
      const ignored: PlannerLlmStreamEvent[] = [];
      for (const line of remaining.split('\n')) {
        this.processLine(line.replace(/\r$/, ''), ignored);
      }
    }

    let finishReason: string | null = 'stop';
    if (this.toolCalls.length > 0) {
      finishReason = 'tool_calls';
    } else if (this.upstreamFinishReason) {
      const upper = this.upstreamFinishReason.toUpperCase();
      if (upper === 'MAX_TOKENS') {
        finishReason = 'length';
      } else if (upper === 'STOP') {
        finishReason = 'stop';
      } else {
        finishReason = this.upstreamFinishReason.toLowerCase();
      }
    }

    return {
      content: this.textChunks.length > 0 ? this.textChunks.join('') : null,
      toolCalls: this.toolCalls,
      usage: this.usage,
      reasoning: this.reasoningChunks.length > 0 ? this.reasoningChunks.join('') : null,
      finishReason,
    };
  }

  private processLine(line: string, out: PlannerLlmStreamEvent[]): void {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      return;
    }

    this.seenChunk = true;

    if (parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      const status = typeof errObj.code === 'number' ? errObj.code : 500;
      const serialized = JSON.stringify(parsed);
      const msg = this.formatError(status, serialized);
      const { retryAfterMs } = parseGeminiRetryResetInfo(serialized);
      throw new PlannerLlmError(msg, status, {
        retryable: isRetryableStatus(status) && !isQuotaMessage(msg),
        contextOverflow: isContextOverflowMessage(msg),
        retryAfterMs,
      });
    }

    const inner =
      parsed.response && typeof parsed.response === 'object'
        ? (parsed.response as Record<string, unknown>)
        : parsed;

    const parsedUsage = parseGeminiUsageMetadata(inner.usageMetadata);
    if (parsedUsage) {
      this.usage = parsedUsage;
    }

    const candidates = Array.isArray(inner.candidates) ? inner.candidates : [];
    const candidate = candidates[0] as Record<string, unknown> | undefined;
    if (!candidate || typeof candidate !== 'object') return;

    if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
      this.upstreamFinishReason = candidate.finishReason;
    }

    const content = candidate.content as Record<string, unknown> | undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];

    let pendingThoughtSignature: string | undefined;

    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== 'object') continue;
      const part = rawPart as Record<string, unknown>;

      const partSignature =
        typeof part.thoughtSignature === 'string' && part.thoughtSignature
          ? part.thoughtSignature
          : typeof part.thought_signature === 'string' && part.thought_signature
            ? part.thought_signature
            : undefined;
      if (partSignature) {
        pendingThoughtSignature = partSignature;
      }

      if (part.thought === true) {
        const thoughtText = typeof part.text === 'string' ? part.text : '';
        if (thoughtText) {
          this.reasoningChunks.push(thoughtText);
          out.push({ type: 'thinking_delta', text: thoughtText });
        }
        continue;
      }

      if (typeof part.text === 'string' && part.text.length > 0) {
        this.textChunks.push(part.text);
        out.push({ type: 'text_delta', text: part.text });
        continue;
      }

      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as Record<string, unknown>;
        const rawName = typeof fc.name === 'string' ? fc.name : 'unknown_tool';
        const restoredName = this.toolNameMap.get(rawName) ?? rawName;
        const callId =
          typeof fc.id === 'string' && fc.id.trim()
            ? fc.id.trim()
            : `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const argsObj = fc.args && typeof fc.args === 'object' ? { ...(fc.args as Record<string, unknown>) } : {};
        // Strip the synthetic placeholder property if the model echoed it on a parameterless tool.
        if (Object.keys(argsObj).length === 1 && argsObj._ !== undefined) {
          delete argsObj._;
        }
        const signature = partSignature ?? pendingThoughtSignature;
        if (signature) {
          rememberGeminiThoughtSignature(callId, signature);
        }
        this.toolCalls.push({
          id: callId,
          type: 'function',
          function: {
            name: restoredName,
            arguments: JSON.stringify(argsObj),
          },
          ...(signature ? { thoughtSignature: signature } : {}),
        });
      }
    }
  }
}
