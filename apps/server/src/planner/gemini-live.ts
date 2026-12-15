import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  DEFAULT_GEMINI_LIVE_IDLE_MINUTES,
  DEFAULT_GEMINI_LIVE_MODEL,
  effectivePlannerModelCapabilities,
  plannerModelHasCapability,
  type GeminiLiveSettingsDto,
  type UpdateGeminiLiveSettingsRequest,
} from '@pocketagent/protocol';
import { safeTokenEqual } from '@pocketagent/node-kit';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/index.js';
import { SETTINGS_ENC_KEY_VAR, decryptSecret, encryptSecret } from '../crypto/secret-box.js';
import {
  PLANNER_GEMINI_LIVE_MODEL_ID_KEY,
  decryptPlannerProviderSecret,
  insertPlannerModel,
  insertPlannerProvider,
  nextPlannerModelSortOrder,
  nextPlannerProviderSortOrder,
  readPlannerModelById,
  readPlannerModels,
  readPlannerProvider,
  readPlannerProviders,
  updatePlannerModel,
  writePlannerGeminiLiveModelId,
} from './store.js';

/**
 * PA-96: the Gemini Live half of the server — the encrypted API key, the
 * feature's settings, and minting the constraint-locked ephemeral token the
 * browser opens its WebSocket with.
 *
 * REST `fetch` rather than `@google/genai`, the same posture
 * `voice/live-stt-client.ts` takes: the whole surface used is one POST, and
 * the SDK would add a large dependency to spell it. The request shape below
 * is what the SDK's own `authTokens.create` converter produces
 * (`bidiGenerateContentSetup` + `fieldMask`), and every field was verified
 * against the real service while building this.
 */

/** secret-box ciphertext of the AI Studio key. Never plaintext, anywhere. */
const GEMINI_API_KEY_KEY = 'planner_gemini_api_key_enc';
const GEMINI_LIVE_MODEL_KEY = 'planner_gemini_live_model';
const GEMINI_LIVE_VOICE_KEY = 'planner_gemini_live_voice';
const GEMINI_LIVE_IDLE_MINUTES_KEY = 'planner_gemini_live_idle_minutes';
export const PLANNER_GEMINI_LIVE_MIGRATED_KEY = 'planner_gemini_live_migrated';

export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com';

function stripModelsPrefix(model: string): string {
  return model.trim().replace(/^models\//, '');
}

function resolveGeminiAuthTokensUrl(baseUrl: string): string {
  let clean = (baseUrl.trim() || GEMINI_API_BASE_URL).replace(/\/+$/, '');
  if (clean.endsWith('/v1beta')) {
    clean = clean.slice(0, -'/v1beta'.length);
  } else if (clean.endsWith('/v1alpha')) {
    clean = clean.slice(0, -'/v1alpha'.length);
  }
  return `${clean}/v1alpha/auth_tokens`;
}

export interface ResolvedGeminiLiveTarget {
  /** `'catalog'` when resolved from `geminiLiveModelId`, `'legacy'` when using legacy settings. */
  source: 'catalog' | 'legacy';
  providerId: string | null;
  providerLabel: string | null;
  modelRowId: string | null;
  baseUrl: string;
  /** Bare Gemini model ID without the `models/` prefix. */
  model: string;
  hasApiKey: boolean;
  apiKey: string | null;
  keyUnreadable: boolean;
  keyError: string | null;
}

/**
 * PA-306: Resolves the Gemini Live API key, base URL, and model ID from the
 * assigned `geminiLiveModelId` (`planner_models` row with `live` capability on
 * a `gemini` provider), falling back to legacy `planner_gemini_api_key_enc` /
 * `planner_gemini_live_model` settings when unassigned.
 */
export function resolveGeminiLiveTarget(
  db: Db,
  encKey: Buffer | undefined,
  logger?: Pick<FastifyBaseLogger, 'error'>,
): ResolvedGeminiLiveTarget {
  const rowId = readSetting(db, PLANNER_GEMINI_LIVE_MODEL_ID_KEY)?.trim() || null;
  if (rowId) {
    const modelRow = readPlannerModelById(db, rowId);
    if (modelRow && plannerModelHasCapability(modelRow, 'live')) {
      const provider = readPlannerProvider(db, modelRow.providerId);
      if (provider && provider.kind === 'gemini') {
        const hasApiKey = Boolean(provider.secretCiphertext && provider.secretCiphertext.length > 0);
        const { apiKey, error } = decryptPlannerProviderSecret(provider, encKey);
        if (hasApiKey && apiKey === null && error) {
          logger?.error(error);
        }
        return {
          source: 'catalog',
          providerId: provider.id,
          providerLabel: provider.label,
          modelRowId: modelRow.id,
          baseUrl: provider.baseUrl.trim() || GEMINI_API_BASE_URL,
          model: stripModelsPrefix(modelRow.modelId),
          hasApiKey,
          apiKey,
          keyUnreadable: hasApiKey && apiKey === null,
          keyError: error,
        };
      }
    }
  }

  const ciphertext = readSetting(db, GEMINI_API_KEY_KEY) ?? '';
  const hasApiKey = ciphertext.length > 0;
  let apiKey: string | null = null;
  let keyError: string | null = null;
  if (hasApiKey) {
    if (encKey === undefined) {
      keyError = `Set ${SETTINGS_ENC_KEY_VAR} to decrypt the stored Gemini API key.`;
    } else {
      try {
        apiKey = decryptSecret(ciphertext, encKey);
      } catch {
        keyError =
          `Could not decrypt the stored Gemini API key with the configured ${SETTINGS_ENC_KEY_VAR}. ` +
          'Re-enter it in Settings to repair it.';
        logger?.error(keyError);
      }
    }
  }

  return {
    source: 'legacy',
    providerId: null,
    providerLabel: null,
    modelRowId: null,
    baseUrl: GEMINI_API_BASE_URL,
    model: stripModelsPrefix(readSetting(db, GEMINI_LIVE_MODEL_KEY) || DEFAULT_GEMINI_LIVE_MODEL),
    hasApiKey,
    apiKey,
    keyUnreadable: hasApiKey && apiKey === null,
    keyError,
  };
}

/**
 * PA-306: One-time boot migration of legacy `planner_gemini_api_key_enc` into
 * the Provider + Model catalog:
 * - If an existing `gemini` provider already carries the same API key, attach
 *   the live model row to that provider (no duplicate key).
 * - Otherwise create a `"Gemini Live (migrated)"` `gemini` provider carrying
 *   the existing encrypted ciphertext directly, add the `live` model row, and
 *   assign `geminiLiveModelId`.
 */
export function migrateLegacyGeminiLiveSettings(
  db: Db,
  encKey: Buffer | undefined,
  logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
): boolean {
  if (readSetting(db, PLANNER_GEMINI_LIVE_MIGRATED_KEY) !== null) return false;
  if (readSetting(db, PLANNER_GEMINI_LIVE_MODEL_ID_KEY)?.trim()) return false;

  const legacyCiphertext = (readSetting(db, GEMINI_API_KEY_KEY) ?? '').trim();
  if (!legacyCiphertext) return false;

  const legacyModelId = stripModelsPrefix(
    readSetting(db, GEMINI_LIVE_MODEL_KEY) || DEFAULT_GEMINI_LIVE_MODEL,
  );
  const existingGeminiProviders = readPlannerProviders(db).filter((p) => p.kind === 'gemini');

  let matchedProvider = existingGeminiProviders.find(
    (p) => p.secretCiphertext === legacyCiphertext,
  );

  if (!matchedProvider && existingGeminiProviders.some((p) => p.secretCiphertext)) {
    if (encKey === undefined) {
      logger?.warn(
        `${GEMINI_API_KEY_KEY} is set alongside existing Gemini providers, but ${SETTINGS_ENC_KEY_VAR} is not configured; ` +
          'deferring Gemini Live migration until a key is set to avoid duplicating providers.',
      );
      return false;
    }
    let legacyPlaintext: string | null = null;
    try {
      legacyPlaintext = decryptSecret(legacyCiphertext, encKey);
    } catch {
      legacyPlaintext = null;
    }
    if (legacyPlaintext !== null) {
      for (const provider of existingGeminiProviders) {
        if (!provider.secretCiphertext) continue;
        try {
          const provPlaintext = decryptSecret(provider.secretCiphertext, encKey);
          if (safeTokenEqual(provPlaintext, legacyPlaintext)) {
            matchedProvider = provider;
            break;
          }
        } catch {
          // Skip unreadable sibling provider.
        }
      }
    }
  }

  const now = Date.now();
  const targetProvider =
    matchedProvider ??
    insertPlannerProvider(db, {
      id: crypto.randomUUID(),
      label: 'Gemini Live (migrated)',
      kind: 'gemini',
      baseUrl: GEMINI_API_BASE_URL,
      endpoints: ['openai'],
      secretCiphertext: legacyCiphertext,
      allowUnattended: false,
      sortOrder: nextPlannerProviderSortOrder(db),
      createdAt: now,
    });

  const existingModels = readPlannerModels(db, targetProvider.id);
  let liveModel = existingModels.find((m) => stripModelsPrefix(m.modelId) === legacyModelId);
  if (liveModel) {
    if (!plannerModelHasCapability(liveModel, 'live')) {
      const nextCaps = [...effectivePlannerModelCapabilities(liveModel.capabilities), 'live'] as const;
      liveModel =
        updatePlannerModel(db, liveModel.id, { capabilities: [...nextCaps] }) ?? liveModel;
    }
  } else {
    liveModel = insertPlannerModel(db, {
      id: crypto.randomUUID(),
      providerId: targetProvider.id,
      modelId: legacyModelId,
      label: legacyModelId,
      supportsEffort: false,
      defaultEffort: null,
      capabilities: ['live'],
      sortOrder: nextPlannerModelSortOrder(db),
      createdAt: now,
    });
  }

  writePlannerGeminiLiveModelId(db, liveModel.id);
  writeSetting(db, GEMINI_API_KEY_KEY, '');
  writeSetting(db, PLANNER_GEMINI_LIVE_MIGRATED_KEY, String(now));

  logger?.info(
    {
      providerId: targetProvider.id,
      reusedProvider: Boolean(matchedProvider),
      modelRowId: liveModel.id,
      modelId: liveModel.modelId,
    },
    'migrated legacy Gemini Live settings into provider catalog',
  );
  return true;
}
/**
 * The *constrained* endpoint: the only one an ephemeral token opens, and the
 * one that enforces the token's locked setup. Ephemeral tokens exist only in
 * `v1alpha`, and only for AI Studio keys — a Vertex deployment would need the
 * server-relay design instead (see the exploration doc, §7 Q4).
 */
export const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained';

/**
 * Single use: a token lifted out of the page after the browser has opened its
 * session is already spent. Verified empirically that *resuming* also consumes
 * a use, which is why every reconnect mints a fresh one rather than reusing.
 */
export const GEMINI_TOKEN_USES = 1;
/** The ticket's "≤30 min message window". */
export const GEMINI_TOKEN_TTL_MS = 30 * 60 * 1000;
/** The session must be opened within this — the browser connects immediately. */
export const GEMINI_TOKEN_NEW_SESSION_TTL_MS = 60 * 1000;

export class GeminiLiveError extends Error {
  override readonly name = 'GeminiLiveError';
  constructor(
    message: string,
    readonly code: 'not_configured' | 'encryption_unavailable' | 'upstream',
    readonly statusCode: number,
  ) {
    super(message);
  }
}

/** One Gemini function declaration. `parametersJsonSchema` rather than
    `parameters`, because the planner's tool schemas are JSON Schema (they
    are sent to OpenAI-compatible endpoints verbatim) and the OpenAPI-subset
    `parameters` field would need a lossy conversion — all 35 built-in tool
    schemas were accepted as-is by the live service. */
export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface GeminiLiveTokenInput {
  /** Without or with the `models/` prefix; normalised here. */
  model: string;
  voice: string | null;
  systemInstruction: string;
  functionDeclarations: readonly GeminiFunctionDeclaration[];
  resumeHandle?: string;
  now: number;
}

/** `models/<id>`, whichever way the operator typed it. */
export function normalizeGeminiModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
}

/**
 * The `POST v1alpha/auth_tokens` body. Pure, so the constraint set — which is
 * the security property of the whole browser-direct design — is asserted by a
 * unit test rather than trusted.
 *
 * `fieldMask` is deliberately absent. With a `bidiGenerateContentSetup`
 * present and no mask, the service locks *every* field of that setup, which
 * is the strictest option; a mask would instead lock only the fields it names
 * and leave the rest for the browser to set. Verified: with no mask, a client
 * `setup` naming a different model, system instruction or tool list is
 * overridden by the token's.
 *
 * Everything that shapes what the model is and may do is in here: model,
 * audio-only output, the system instruction (persona, memories, the live-mode
 * rules) and the exact tool list the planner would offer this agent. What is
 * *not* here is conversation history, which the browser replays as
 * `clientContent` after `setupComplete` — that is the user's own chat, so
 * letting the page send it grants nothing.
 */
export function buildGeminiLiveTokenRequest(input: GeminiLiveTokenInput): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = { responseModalities: ['AUDIO'] };
  if (input.voice) {
    generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: input.voice } } };
  }
  const setup: Record<string, unknown> = {
    model: normalizeGeminiModel(input.model),
    generationConfig,
    systemInstruction: { parts: [{ text: input.systemInstruction }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    // The handle has to be baked in here, not sent by the browser: under a
    // constrained token `sessionResumption` is locked, and a client-supplied
    // handle was observed to be silently ignored — the "resumed" session had
    // no memory of the conversation at all.
    sessionResumption: input.resumeHandle ? { handle: input.resumeHandle } : {},
    // Without it an audio session is capped at ~15 minutes; the sliding window
    // trades the oldest context for an unbounded session.
    contextWindowCompression: { slidingWindow: {} },
  };
  if (input.functionDeclarations.length > 0) {
    setup.tools = [{ functionDeclarations: input.functionDeclarations }];
  }
  return {
    uses: GEMINI_TOKEN_USES,
    expireTime: new Date(input.now + GEMINI_TOKEN_TTL_MS).toISOString(),
    newSessionExpireTime: new Date(input.now + GEMINI_TOKEN_NEW_SESSION_TTL_MS).toISOString(),
    bidiGenerateContentSetup: setup,
  };
}

export interface GeminiLiveServiceOptions {
  db: Db;
  /** `undefined` makes the feature unavailable without failing the boot. */
  encKey: Buffer | undefined;
  logger: Pick<FastifyBaseLogger, 'warn' | 'error' | 'info'>;
  /** Injected in tests so no real network call is ever made. */
  fetchImpl?: typeof fetch;
}

export interface MintedGeminiToken {
  token: string;
  model: string;
  expiresAt: number;
  newSessionExpiresAt: number;
}

/**
 * Owns the key and the settings. The key exists in plaintext in exactly two
 * places: the `PATCH` request body that sets it, and the `x-goog-api-key`
 * header of the one outbound mint request. It is never logged, never returned
 * by a route (no reveal endpoint — nothing outside this server ever needs it
 * back), and never stored unencrypted, the same boundary
 * `CustomClaudeProviderStore` and `TelegramBotStore` draw.
 */
export class GeminiLiveService {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GeminiLiveServiceOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    const target = resolveGeminiLiveTarget(opts.db, opts.encKey);
    if (target.hasApiKey && opts.encKey === undefined) {
      opts.logger.warn(
        `${SETTINGS_ENC_KEY_VAR} is not set, so the stored Gemini API key cannot be used. ` +
          'Gemini Live stays unavailable until the key that encrypted it is configured.',
      );
    }
  }

  get encryptionAvailable(): boolean {
    return this.opts.encKey !== undefined;
  }

  settings(): GeminiLiveSettingsDto {
    const target = resolveGeminiLiveTarget(this.opts.db, this.opts.encKey, this.opts.logger);
    const available = target.apiKey !== null && target.apiKey.length > 0;
    return {
      encryptionAvailable: this.encryptionAvailable,
      hasApiKey: target.hasApiKey,
      keyUnreadable: target.keyUnreadable,
      available,
      model: target.model,
      voice: readSetting(this.opts.db, GEMINI_LIVE_VOICE_KEY) || null,
      idleMinutes: this.idleMinutes(),
    };
  }

  /** Whether a token could be minted right now. */
  isAvailable(): boolean {
    const target = resolveGeminiLiveTarget(this.opts.db, this.opts.encKey, this.opts.logger);
    return target.apiKey !== null && target.apiKey.length > 0;
  }

  update(req: UpdateGeminiLiveSettingsRequest): GeminiLiveSettingsDto {
    if (req.clearApiKey) {
      writeSetting(this.opts.db, GEMINI_API_KEY_KEY, '');
    } else if (req.apiKey !== undefined && req.apiKey.trim().length > 0) {
      if (this.opts.encKey === undefined) {
        throw new GeminiLiveError(
          `Set ${SETTINGS_ENC_KEY_VAR} to store a Gemini API key.`,
          'encryption_unavailable',
          409,
        );
      }
      writeSetting(this.opts.db, GEMINI_API_KEY_KEY, encryptSecret(req.apiKey.trim(), this.opts.encKey));
    }
    if (req.model !== undefined) {
      writeSetting(this.opts.db, GEMINI_LIVE_MODEL_KEY, req.model.replace(/^models\//, ''));
    }
    if (req.voice !== undefined) writeSetting(this.opts.db, GEMINI_LIVE_VOICE_KEY, req.voice ?? '');
    if (req.idleMinutes !== undefined) {
      writeSetting(this.opts.db, GEMINI_LIVE_IDLE_MINUTES_KEY, String(req.idleMinutes));
    }
    return this.settings();
  }

  model(): string {
    return resolveGeminiLiveTarget(this.opts.db, this.opts.encKey).model;
  }

  idleMinutes(): number {
    const raw = readSetting(this.opts.db, GEMINI_LIVE_IDLE_MINUTES_KEY);
    const parsed = raw === null || raw === '' ? NaN : Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_GEMINI_LIVE_IDLE_MINUTES;
  }

  /**
   * Mints one ephemeral token. The caller has already assembled the system
   * instruction and tool list from the chat's real context.
   */
  async mintToken(input: Omit<GeminiLiveTokenInput, 'model' | 'voice' | 'now'>): Promise<MintedGeminiToken> {
    const target = resolveGeminiLiveTarget(this.opts.db, this.opts.encKey, this.opts.logger);
    if (target.apiKey === null || target.apiKey.length === 0) {
      throw new GeminiLiveError(
        target.keyUnreadable
          ? 'The stored Gemini API key cannot be decrypted. Re-enter it in Settings.'
          : target.source === 'catalog'
            ? 'The assigned Gemini provider has no API key configured. Add an API key in Settings → Providers & Models.'
            : 'Gemini Live is not configured. Add a Gemini API key in Settings.',
        'not_configured',
        409,
      );
    }
    const now = Date.now();
    const voice = readSetting(this.opts.db, GEMINI_LIVE_VOICE_KEY) || null;
    const body = buildGeminiLiveTokenRequest({ ...input, model: target.model, voice, now });
    let res: Response;
    try {
      res = await this.fetchImpl(resolveGeminiAuthTokensUrl(target.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': target.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new GeminiLiveError(`Could not reach Gemini: ${(err as Error).message}`, 'upstream', 502);
    }
    const text = await res.text();
    if (!res.ok) {
      // Google's error body names the problem (bad key, unknown model, a
      // schema it rejects) and never echoes the key, so it is safe to show.
      throw new GeminiLiveError(`Gemini refused to mint a token (${res.status}): ${summarizeGoogleError(text)}`, 'upstream', 502);
    }
    let name: unknown;
    try {
      name = (JSON.parse(text) as { name?: unknown }).name;
    } catch {
      name = undefined;
    }
    if (typeof name !== 'string' || !name.startsWith('auth_tokens/')) {
      throw new GeminiLiveError('Gemini answered the token request without a token.', 'upstream', 502);
    }
    return {
      token: name,
      model: normalizeGeminiModel(target.model),
      expiresAt: now + GEMINI_TOKEN_TTL_MS,
      newSessionExpiresAt: now + GEMINI_TOKEN_NEW_SESSION_TTL_MS,
    };
  }
}

function summarizeGoogleError(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === 'string') return parsed.error.message.slice(0, 300);
  } catch {
    // fall through
  }
  return body.slice(0, 300) || 'no details';
}
