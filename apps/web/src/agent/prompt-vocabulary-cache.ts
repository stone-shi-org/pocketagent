/**
 * PA-243: Per-host in-memory cache for project vocabulary (`files`, `branches`)
 * loaded once when opening a coding session or conversation preview.
 *
 * Ensures zero network calls occur while typing.
 */

import type { PromptVocabularyResponse } from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { DEFAULT_HOST_ID } from '../api/host.js';

const EMPTY_VOCAB: PromptVocabularyResponse = { files: [], branches: [] };
const cache = new Map<string, PromptVocabularyResponse>();
const inFlight = new Map<string, Promise<PromptVocabularyResponse>>();

function keyFor(hostId: string, scopeKey: string): string {
  return `${hostId || DEFAULT_HOST_ID}::${scopeKey}`;
}

export function getCachedProjectVocabulary(
  hostId: string,
  scopeKey: string,
): PromptVocabularyResponse {
  if (!scopeKey) return EMPTY_VOCAB;
  return cache.get(keyFor(hostId, scopeKey)) ?? EMPTY_VOCAB;
}

export async function loadProjectVocabulary(
  api: Pick<ApiClient, 'getPromptVocabulary'>,
  hostId: string,
  scopeKey: string,
  target: { sessionId?: string; projectPath?: string },
): Promise<PromptVocabularyResponse> {
  if (!scopeKey) return EMPTY_VOCAB;
  const k = keyFor(hostId, scopeKey);
  const existing = cache.get(k);
  if (existing !== undefined) return existing;

  const pending = inFlight.get(k);
  if (pending) return pending;

  const promise = api
    .getPromptVocabulary(target)
    .then((res) => {
      const normalized: PromptVocabularyResponse = {
        files: res.files ?? [],
        branches: res.branches ?? [],
      };
      cache.set(k, normalized);
      return normalized;
    })
    .catch(() => EMPTY_VOCAB)
    .finally(() => {
      inFlight.delete(k);
    });

  inFlight.set(k, promise);
  return promise;
}

export function resetProjectVocabularyCache(): void {
  cache.clear();
  inFlight.clear();
}
