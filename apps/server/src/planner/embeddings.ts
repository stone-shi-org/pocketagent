import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  GEMINI_PROVIDER_DEFAULTS,
  OPENAI_PROVIDER_DEFAULTS,
  plannerModelHasCapability,
  type PlannerProviderKind,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/index.js';
import { SETTINGS_ENC_KEY_VAR, encryptSecret } from '../crypto/secret-box.js';
import { GeminiApiPlannerProvider } from './gemini-api.js';
import { PlannerLlmClient, PlannerLlmError } from './llm-client.js';
import {
  PLANNER_EMBEDDING_API_KEY_KEY,
  PLANNER_EMBEDDING_BASE_URL_KEY,
  PLANNER_EMBEDDING_MODEL_ID_KEY,
  PLANNER_EMBEDDING_MODEL_ROW_ID_KEY,
  decryptPlannerProviderSecret,
  insertPlannerModel,
  insertPlannerProvider,
  nextPlannerModelSortOrder,
  nextPlannerProviderSortOrder,
  readPlannerModelById,
  readPlannerProvider,
  revealPlannerEmbeddingApiKey,
  writePlannerEmbeddingModelRowId,
} from './store.js';

/**
 * PA-306: Flag marking that legacy `planner_embedding_*` settings have been
 * migrated into a registered `planner_providers` + `planner_models` row.
 */
export const PLANNER_EMBEDDING_MIGRATED_KEY = 'planner_embedding_migrated';

export interface ResolvedEmbeddingTarget {
  /** `'catalog'` when resolved from `embeddingModelRowId`, `'legacy'` for pre-migration fallback. */
  source: 'catalog' | 'legacy';
  providerId: string | null;
  providerKind: PlannerProviderKind;
  providerLabel: string | null;
  modelRowId: string | null;
  baseUrl: string;
  modelId: string;
  apiKey: string | null;
  /** Non-null when the assigned provider has an encrypted secret that could not be decrypted. */
  keyError: string | null;
}

export interface EmbeddingClient {
  embed(
    model: string,
    input: string[],
    opts?: { timeoutMs?: number },
  ): Promise<{ embeddings: number[][] }>;
}

function defaultBaseUrlForEmbeddingProvider(kind: PlannerProviderKind): string {
  if (kind === 'gemini') return GEMINI_PROVIDER_DEFAULTS.baseUrl;
  if (kind === 'openai') return OPENAI_PROVIDER_DEFAULTS.baseUrl;
  return '';
}

/**
 * PA-306: Unified embeddings target resolver shared by Pocket Agent Memory,
 * Notes/Document workspace semantic indexing, and the embeddings test route.
 *
 * Resolution order:
 * 1. Assigned `embeddingModelRowId` (`planner_models` row with `embedding`
 *    capability + its parent `planner_providers` row).
 * 2. Legacy `planner_embedding_base_url` + `planner_embedding_model_id`
 *    fallback (keeps existing deployments and deferred-encryption setups
 *    working seamlessly).
 */
export function resolveEmbeddingTarget(
  db: Db,
  settingsEncKey: Buffer | undefined,
): ResolvedEmbeddingTarget | null {
  const rowId = readSetting(db, PLANNER_EMBEDDING_MODEL_ROW_ID_KEY)?.trim() || null;
  if (rowId) {
    const model = readPlannerModelById(db, rowId);
    if (model && plannerModelHasCapability(model, 'embedding')) {
      const provider = readPlannerProvider(db, model.providerId);
      if (provider) {
        const baseUrl = provider.baseUrl.trim() || defaultBaseUrlForEmbeddingProvider(provider.kind);
        if (baseUrl.length > 0) {
          const { apiKey, error } = decryptPlannerProviderSecret(provider, settingsEncKey);
          return {
            source: 'catalog',
            providerId: provider.id,
            providerKind: provider.kind,
            providerLabel: provider.label,
            modelRowId: model.id,
            baseUrl,
            modelId: model.modelId,
            apiKey,
            keyError: error,
          };
        }
      }
    }
  }

  const legacyBaseUrl = readSetting(db, PLANNER_EMBEDDING_BASE_URL_KEY)?.trim() || null;
  const legacyModelId = readSetting(db, PLANNER_EMBEDDING_MODEL_ID_KEY)?.trim() || null;
  if (legacyBaseUrl && legacyModelId) {
    return {
      source: 'legacy',
      providerId: null,
      providerKind: 'openai-compatible',
      providerLabel: null,
      modelRowId: null,
      baseUrl: legacyBaseUrl,
      modelId: legacyModelId,
      apiKey: revealPlannerEmbeddingApiKey(db),
      keyError: null,
    };
  }

  return null;
}

/**
 * Creates a unified `EmbeddingClient` for a `ResolvedEmbeddingTarget`:
 * - Native Gemini (`kind === 'gemini'`): uses `:embedContent` / `:batchEmbedContents`
 *   with `x-goog-api-key`.
 * - OpenAI / OpenAI-compatible (all other kinds): uses `/v1/embeddings` with
 *   optional `Authorization: Bearer`.
 */
export function createEmbeddingClient(
  target: ResolvedEmbeddingTarget,
  opts?: { fetchImpl?: typeof fetch },
): EmbeddingClient {
  if (target.keyError) {
    const message = target.keyError;
    return {
      async embed(): Promise<{ embeddings: number[][] }> {
        throw new PlannerLlmError(message);
      },
    };
  }

  if (target.providerKind === 'gemini') {
    const provider = new GeminiApiPlannerProvider({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    return {
      embed: (model, input, embedOpts) => provider.embed(model, input, embedOpts),
    };
  }

  const client = new PlannerLlmClient({
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    providerKind: target.providerKind,
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  return {
    embed: (model, input, embedOpts) => client.embed(model, input, embedOpts),
  };
}

/**
 * PA-306: One-time boot migration of legacy `planner_embedding_base_url` /
 * `planner_embedding_model_id` / `planner_embedding_api_key` into a registered
 * `"Embeddings (migrated)"` (`openai-compatible`) provider + `embedding`-tagged
 * model row, linked via `embeddingModelRowId`.
 *
 * Follows PA-28's deferral rule when a legacy API key is present without
 * `POCKETAGENT_SETTINGS_ENC_KEY`: never writes plaintext into
 * `planner_providers.secret_ciphertext`, never fails boot, and leaves legacy
 * fallback active until an encryption key is configured.
 */
export function migrateLegacyEmbeddingSettings(
  db: Db,
  settingsEncKey: Buffer | undefined,
  logger?: Pick<FastifyBaseLogger, 'info' | 'warn'>,
): boolean {
  if (readSetting(db, PLANNER_EMBEDDING_MIGRATED_KEY) !== null) return false;
  if (readSetting(db, PLANNER_EMBEDDING_MODEL_ROW_ID_KEY)?.trim()) return false;

  const legacyBaseUrl = (readSetting(db, PLANNER_EMBEDDING_BASE_URL_KEY) ?? '').trim();
  const legacyModelId = (readSetting(db, PLANNER_EMBEDDING_MODEL_ID_KEY) ?? '').trim();
  if (!legacyBaseUrl || !legacyModelId) return false;

  const legacyApiKey = (readSetting(db, PLANNER_EMBEDDING_API_KEY_KEY) ?? '').trim();
  let secretCiphertext: string | null = null;
  if (legacyApiKey.length > 0) {
    if (settingsEncKey === undefined) {
      logger?.warn(
        `${PLANNER_EMBEDDING_API_KEY_KEY} is set in settings, but ${SETTINGS_ENC_KEY_VAR} is not configured; ` +
          'deferring embedding provider migration into planner_providers until a key is set.',
      );
      return false;
    }
    secretCiphertext = encryptSecret(legacyApiKey, settingsEncKey);
  }

  const now = Date.now();
  const provider = insertPlannerProvider(db, {
    id: crypto.randomUUID(),
    label: 'Embeddings (migrated)',
    kind: 'openai-compatible',
    baseUrl: legacyBaseUrl,
    endpoints: ['openai'],
    secretCiphertext,
    allowUnattended: false,
    sortOrder: nextPlannerProviderSortOrder(db),
    createdAt: now,
  });

  const model = insertPlannerModel(db, {
    id: crypto.randomUUID(),
    providerId: provider.id,
    modelId: legacyModelId,
    label: legacyModelId,
    supportsEffort: false,
    defaultEffort: null,
    capabilities: ['embedding'],
    sortOrder: nextPlannerModelSortOrder(db),
    createdAt: now,
  });

  writePlannerEmbeddingModelRowId(db, model.id);
  writeSetting(db, PLANNER_EMBEDDING_BASE_URL_KEY, '');
  writeSetting(db, PLANNER_EMBEDDING_API_KEY_KEY, '');
  writeSetting(db, PLANNER_EMBEDDING_MODEL_ID_KEY, '');
  writeSetting(db, PLANNER_EMBEDDING_MIGRATED_KEY, String(now));

  logger?.info(
    { providerId: provider.id, modelRowId: model.id, modelId: model.modelId },
    'migrated legacy embedding settings into provider catalog',
  );
  return true;
}
