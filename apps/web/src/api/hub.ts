import {
  HubAgentBuildsResponse,
  HubAgentSummaryResponse,
  HubDiscoveryResponse,
  HubNotesSearchResponse,
  HubTranscriptSearchResponse,
  MarkHubAgentBuildsSeenResponse,
  PushStatusResponse,
  HubHostListResponse,
  HubTemplateListResponse,
  InstantiateHubTemplateResponse,
  type CreateHubTemplateRequest,
  type HubNotesSearchRequest,
  type HubTranscriptSearchRequestInput,
  type HubTemplate,
  type InstantiateHubTemplateRequest,
  type MarkHubAgentBuildsSeenRequest,
  type ProvisioningResult,
  type HubHostEntry,
  type HubFleetActionResponse,
  type HubFleetState,
  type HubFleetStep,
  type UpdateHubTemplateRequest,
  type CreateHubMcpClientTokenRequest,
  type CreateHubMcpClientTokenResponse,
  type HubMcpClientTokenListResponse,
  type UpdateHubMcpClientTokenRequest,
  type HubMcpAttachState,
  type HubWebhookRoutingState,
  type SetHubWebhookRoutingRequest,
} from '@pocketagent/protocol';
import { ApiError } from './client.js';

/**
 * The Hub's own API — its host registry (PA-66) and its config templates
 * (PA-70).
 *
 * Deliberately *not* part of `createApiClient`: every method there takes a
 * `HostEndpoint` and reaches one backend through its `/h/<id>/` prefix, and
 * these five routes are the opposite — they live on the origin that served
 * this bundle, which with a Hub in front is the Hub itself. Adding them to the
 * host-scoped client would make "which machine does this call go to" a
 * question with two answers, and the wrong one is silent (see
 * `hosts/host-scoping.test.ts`).
 *
 * Plain `fetch` with `credentials: 'same-origin'`, exactly as
 * `hosts/directory.ts` already does for `/api/hub/hosts`: one relative path,
 * the browser attaches the HttpOnly Hub session cookie, and nothing here ever
 * sees a token.
 */
async function hubRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : { accept: 'application/json' },
    ...init,
  });

  const text = await response.text();
  let body: unknown;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new ApiError(
      `Unexpected response from the Hub (${response.status}).`,
      response.status,
      'bad_response',
    );
  }

  if (!response.ok) {
    const error = (body as { error?: { code?: string; message?: string } }).error;
    // Kept as an `ApiError` so a 401 here reaches `App`'s single handler and
    // drops to the login screen like any other — authenticating is per origin,
    // and with a Hub in front that origin is the Hub.
    throw new ApiError(
      error?.message ?? `The Hub refused that (${response.status}).`,
      response.status,
      error?.code ?? 'hub_error',
    );
  }
  return body as T;
}

/**
 * Every template this Hub holds.
 *
 * The one response here that is *parsed* rather than cast, for the reason
 * `probeHostInfo` gives for `/api/hosts`: this is also the probe that decides
 * whether a Hub is answering at all (a backend serves a JSON 404 for anything
 * under `/api/` it does not know), so "did not parse" has to be a clean
 * negative rather than a crash in a `map`.
 */
export async function listHubTemplates(): Promise<HubTemplate[]> {
  const body = await hubRequest<unknown>('/api/hub/templates');
  const parsed = HubTemplateListResponse.safeParse(body);
  if (!parsed.success) {
    throw new ApiError('This origin is not a PocketAgent Hub.', 404, 'not_a_hub');
  }
  return parsed.data.templates;
}

export async function createHubTemplate(body: CreateHubTemplateRequest): Promise<HubTemplate> {
  const { template } = await hubRequest<{ template: HubTemplate }>('/api/hub/templates', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return template;
}

export async function updateHubTemplate(
  id: string,
  body: UpdateHubTemplateRequest,
): Promise<HubTemplate> {
  const { template } = await hubRequest<{ template: HubTemplate }>(
    `/api/hub/templates/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  );
  return template;
}

export async function deleteHubTemplate(id: string): Promise<void> {
  await hubRequest<{ ok: boolean }>(`/api/hub/templates/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/**
 * Write a template onto one or more hosts.
 *
 * The `secrets` in `body` exist only for the duration of this call: they are
 * in the request the Hub spends on one outbound write each and are in no
 * column of its database (see `SecretHole`), so the caller clears its own copy
 * as soon as this resolves — on failure as much as on success.
 */
export async function instantiateHubTemplate(
  id: string,
  body: InstantiateHubTemplateRequest,
): Promise<ProvisioningResult[]> {
  const raw = await hubRequest<unknown>(
    `/api/hub/templates/${encodeURIComponent(id)}/instantiate`,
    { method: 'POST', body: JSON.stringify(body) },
  );
  const parsed = InstantiateHubTemplateResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The Hub answered something this app could not read.', 502, 'bad_response');
  }
  return parsed.data.results;
}

/**
 * The Hub's host registry, as the Hub itself spells it.
 *
 * Read here rather than taken from `useHostDirectory().hosts`, and the reason
 * is a correctness one rather than a preference: a `HostRecord`'s
 * `endpoint.id` is the *routing* id used in `#/h/<id>/...`, and for the Hub's
 * default host that is deliberately `DEFAULT_HOST_ID` — the bare-root mount —
 * not the registry id the Hub knows that machine by. `hostIds` in an
 * instantiate request is the registry id (`HubHostId`), so provisioning built
 * from a `HostRecord` would send `local` and the Hub would answer "no such
 * host" for the one machine most likely to be picked first.
 *
 * It also carries `enabled` and the Hub's own health verdict, which is what
 * the host picker needs to say why a host is not a good target.
 */
export async function listHubHosts(): Promise<HubHostEntry[]> {
  const body = await hubRequest<unknown>('/api/hub/hosts');
  const parsed = HubHostListResponse.safeParse(body);
  if (!parsed.success) {
    throw new ApiError('This origin is not a PocketAgent Hub.', 404, 'not_a_hub');
  }
  return parsed.data.hosts;
}

/**
 * Backends this Hub has heard advertising on the network (PA-110) —
 * suggestions to add, never registry rows. Parsed rather than cast, for the
 * reason `listHubTemplates` gives: a backend answers a JSON 404 here.
 */
export async function getHubDiscovery(): Promise<HubDiscoveryResponse> {
  return HubDiscoveryResponse.parse(await hubRequest<unknown>('/api/hub/discovery'));
}

/** Sends a fresh mDNS query and answers once replies have had time to arrive. */
export async function refreshHubDiscovery(): Promise<HubDiscoveryResponse> {
  return HubDiscoveryResponse.parse(
    await hubRequest<unknown>('/api/hub/discovery/refresh', { method: 'POST' }),
  );
}

/**
 * The Hub's push relay, per host (PA-73). The same origin route
 * `PushToggle` reads; here so the Hub page can list every host's stream
 * rather than only warn when one is down.
 */
export async function getHubPushStatus(): Promise<PushStatusResponse> {
  return PushStatusResponse.parse(await hubRequest<unknown>('/api/push/status'));
}

/** Sends a test notification to every browser subscribed to this Hub. */
export async function sendHubTestPush(): Promise<{ sent: number; pruned: number }> {
  return hubRequest<{ sent: number; pruned: number }>('/api/push/test', { method: 'POST' });
}

// ---- PA-134: the Fleet agent -------------------------------------------------

export async function getHubFleet(): Promise<HubFleetState> {
  return hubRequest<HubFleetState>('/api/hub/fleet');
}

/**
 * The outcome of an enable / move / disable, success or not. A refusal still
 * carries the steps that ran (a dispatch token minted on one host before the
 * coordinator turned out to have no LLM endpoint, say) and the state after,
 * because "what did it do before it stopped" is the question an operator has.
 */
export interface HubFleetActionOutcome {
  ok: boolean;
  fleet: HubFleetState | null;
  steps: HubFleetStep[];
  error: string | null;
}

export async function runHubFleetAction(
  action: 'enable' | 'move' | 'disable',
  body?: { hostId: string; hubUrl?: string },
): Promise<HubFleetActionOutcome> {
  const response = await fetch(`/api/hub/fleet/${action}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : { accept: 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Partial<HubFleetActionResponse> & { error?: { code?: string; message?: string } } = {};
  try {
    parsed = (await response.json()) as typeof parsed;
  } catch {
    /* not JSON */
  }
  if (response.status === 401) {
    throw new ApiError(parsed.error?.message ?? 'Authentication required.', 401, 'unauthorized');
  }
  return {
    ok: response.ok,
    fleet: parsed.fleet ?? null,
    steps: parsed.steps ?? [],
    error: response.ok ? null : (parsed.error?.message ?? `The Hub refused that (${response.status}).`),
  };
}

// ---- PA-169: Hub MCP client tokens -------------------------------------------

export async function listHubMcpTokens(): Promise<HubMcpClientTokenListResponse> {
  return hubRequest<HubMcpClientTokenListResponse>('/api/hub/mcp/tokens');
}

export async function createHubMcpToken(body: CreateHubMcpClientTokenRequest): Promise<CreateHubMcpClientTokenResponse> {
  return hubRequest<CreateHubMcpClientTokenResponse>('/api/hub/mcp/tokens', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateHubMcpToken(id: string, body: UpdateHubMcpClientTokenRequest): Promise<void> {
  await hubRequest<unknown>(`/api/hub/mcp/tokens/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function revokeHubMcpToken(id: string): Promise<void> {
  await hubRequest<unknown>(`/api/hub/mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function getHubMcpAttach(): Promise<HubMcpAttachState> {
  return hubRequest<HubMcpAttachState>('/api/hub/mcp/attach');
}

export async function setHubMcpAttach(enabled: boolean, hubUrl?: string): Promise<HubMcpAttachState> {
  return hubRequest<HubMcpAttachState>(`/api/hub/mcp/attach/${enabled ? 'enable' : 'disable'}`, {
    method: 'POST',
    ...(enabled ? { body: JSON.stringify({ hubUrl }) } : {}),
  });
}

// ---- PA-171: webhook routing ---------------------------------------------------

/** Per bound backend: may its webhooks dispatch to other hosts, and which. */
export async function getHubWebhookRouting(): Promise<HubWebhookRoutingState> {
  return hubRequest<HubWebhookRoutingState>('/api/hub/webhook-routing');
}

export async function setHubWebhookRouting(
  hostId: string,
  body: SetHubWebhookRoutingRequest,
): Promise<HubWebhookRoutingState> {
  return hubRequest<HubWebhookRoutingState>(`/api/hub/webhook-routing/${encodeURIComponent(hostId)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function disableHubWebhookRouting(hostId: string): Promise<HubWebhookRoutingState> {
  return hubRequest<HubWebhookRoutingState>(`/api/hub/webhook-routing/${encodeURIComponent(hostId)}`, {
    method: 'DELETE',
  });
}

// ---- PA-196 (Notes 9): Hub search across machines ------------------------------

/**
 * Search Notes vaults across all enabled bound hosts behind this Hub.
 * Calls the Hub's own `POST /api/hub/notes/search` with the browser's Hub
 * session cookie; one dead or old host never fails the call.
 */
export async function searchHubNotes(
  body: HubNotesSearchRequest,
  signal?: AbortSignal,
): Promise<HubNotesSearchResponse> {
  const raw = await hubRequest<unknown>('/api/hub/notes/search', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const parsed = HubNotesSearchResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The Hub returned an unexpected Notes search response.', 502, 'bad_response');
  }
  return parsed.data;
}

// ---- PA-324 (Epic PA-320): Hub chat transcript search across machines ---------

/**
 * Search coding-agent and Pocket Agent chat transcripts across all enabled
 * bound hosts behind this Hub (`POST /api/hub/transcripts/search`).
 * Uses the browser's Hub session cookie; one dead or older host never fails the call.
 */
export async function searchHubTranscripts(
  body: HubTranscriptSearchRequestInput,
  signal?: AbortSignal,
): Promise<HubTranscriptSearchResponse> {
  const raw = await hubRequest<unknown>('/api/hub/transcripts/search', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const parsed = HubTranscriptSearchResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      'The Hub returned an unexpected chat transcript search response.',
      502,
      'bad_response',
    );
  }
  return parsed.data;
}

// ---- PA-251 (Epic PA-249): Hub live agents dashboard ---------------------------

/**
 * Live per-host agent status counts aggregated by the Hub (`GET /api/hub/agents/summary`).
 *
 * Talks exclusively to the Hub origin with the browser's Hub session cookie
 * (never through a host-scoped client). Counts only — never carries session or
 * chat metadata.
 */
export async function getHubAgentSummary(signal?: AbortSignal): Promise<HubAgentSummaryResponse> {
  const raw = await hubRequest<unknown>(
    '/api/hub/agents/summary',
    signal ? { signal } : undefined,
  );
  const parsed = HubAgentSummaryResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The Hub returned an unexpected agent summary response.', 502, 'bad_response');
  }
  return parsed.data;
}

// ---- PA-261 (Epic PA-257): Hub aggregated CI agent builds ----------------------

/**
 * Aggregated & deduplicated agent CI builds across all bound hosts behind this
 * Hub (`GET /api/hub/ci/agent-builds`).
 *
 * Talks exclusively to the Hub origin with the browser's Hub session cookie.
 */
export async function getHubCiAgentBuilds(signal?: AbortSignal): Promise<HubAgentBuildsResponse> {
  const raw = await hubRequest<unknown>(
    '/api/hub/ci/agent-builds',
    signal ? { signal } : undefined,
  );
  const parsed = HubAgentBuildsResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The Hub returned an unexpected CI builds response.', 502, 'bad_response');
  }
  return parsed.data;
}

/**
 * Mark finished CI builds seen on their owning host(s) via the Hub fan-out
 * route (`POST /api/hub/ci/agent-builds/seen`).
 */
export async function markHubCiAgentBuildsSeen(
  body: MarkHubAgentBuildsSeenRequest = {},
): Promise<MarkHubAgentBuildsSeenResponse> {
  const raw = await hubRequest<unknown>('/api/hub/ci/agent-builds/seen', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const parsed = MarkHubAgentBuildsSeenResponse.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The Hub returned an unexpected CI builds seen response.', 502, 'bad_response');
  }
  return parsed.data;
}
