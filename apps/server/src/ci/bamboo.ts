import type { CiBuildRun, CiBuildState } from '@pocketagent/protocol';

/**
 * PA-259: Atlassian Bamboo REST client & pure response mapper.
 *
 * Implements the 3-endpoint lookup strategy and state-mapping rules verified
 * live against Bamboo 12.1.8 in PA-258 (`docs/build-watch-phase0-findings.md` §2):
 *
 * 1. Active sweep (1 req / poll / connection):
 *    `GET /rest/api/latest/result?includeAllStates=true&lifeCycleState=Pending,Queued,InProgress&expand=results.result&max-results=50`
 * 2. Tracked build update (once `buildResultKey` is known):
 *    `GET /rest/api/latest/result/{buildResultKey}`
 * 3. Changeset lookup (for `waiting` watches, multi-plan fan-out, branch plans):
 *    `GET /rest/api/latest/result/byChangeset/{sha}?expand=results.result`
 *    (+ fallback `byCheckoutChangeset/{sha}?expand=results.result` for zero-diff /
 *     initial branch pushes per BAM-17147)
 *
 * Security invariants:
 * - Never expand `changes`; immediately discard `buildReason`, `reasonSummary`,
 *   `triggerSentence`, and any other free-text fields from Bamboo JSON.
 * - Never include the Bearer token or raw upstream response bodies in thrown
 *   errors or returned values.
 */

export const DEFAULT_BAMBOO_FETCH_TIMEOUT_MS = 10_000;

export interface BambooRequestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BambooParsedBuild {
  run: CiBuildRun;
  vcsRevisionKey: string | null;
}

export interface BambooTestOutcome {
  ok: boolean;
  message: string;
  serverVersion: string | null;
}

export class BambooHttpError extends Error {
  override readonly name = 'BambooHttpError';
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/**
 * Map Bamboo's `(lifeCycleState, buildState)` pair to PA-257's canonical state.
 *
 * CRITICAL (verified live in PA-258 on `EM-EM-44` & `LIV-LIV-34`):
 * Cancelled/stopped builds have `lifeCycleState: "NotBuilt"`, `buildState: "Unknown"`,
 * and `finished: false`. Always switch on `lifeCycleState` first — never test
 * `finished` alone.
 */
export function mapBambooState(
  lifeCycleState: string | undefined,
  buildState: string | undefined,
): CiBuildState {
  switch (lifeCycleState) {
    case 'Pending':
    case 'Queued':
      return 'queued';
    case 'InProgress':
      return 'running';
    case 'NotBuilt':
      return 'cancelled';
    case 'Finished':
      if (buildState === 'Successful') return 'passed';
      if (buildState === 'Failed') return 'failed';
      return 'cancelled';
    default:
      return 'waiting';
  }
}

const HEX_40_RE = /^[0-9a-f]{40}$/i;
const BUILD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/;

function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function parseNonNegInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw);
}

/**
 * Parse a single Bamboo REST build result object into a redacted `CiBuildRun`.
 *
 * Only structured keys, numbers, states, timestamps, and progress percentages
 * are extracted; `buildReason`, `reasonSummary`, `triggerSentence`, and any
 * commit metadata are dropped on the floor.
 */
export function parseBambooResultItem(
  raw: unknown,
  normalizedBaseUrl: string,
  connectionId: string,
): BambooParsedBuild | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  const rawKey =
    typeof obj.buildResultKey === 'string' && obj.buildResultKey.trim()
      ? obj.buildResultKey.trim()
      : typeof obj.key === 'string' && obj.key.trim()
        ? obj.key.trim()
        : null;
  if (!rawKey || !BUILD_KEY_RE.test(rawKey)) return null;

  const planObj = typeof obj.plan === 'object' && obj.plan !== null ? (obj.plan as Record<string, unknown>) : null;
  const rawPlanKey =
    typeof planObj?.key === 'string' && planObj.key.trim()
      ? planObj.key.trim()
      : rawKey.replace(/-\d+$/, '');
  const planKey = rawPlanKey || rawKey;

  const buildNumber =
    parseNonNegInt(obj.buildNumber) ??
    (() => {
      const m = /-(\d+)$/.exec(rawKey);
      return m?.[1] ? Number(m[1]) : null;
    })();

  const lifeCycleState = typeof obj.lifeCycleState === 'string' ? obj.lifeCycleState : undefined;
  const buildState =
    typeof obj.buildState === 'string'
      ? obj.buildState
      : typeof obj.state === 'string'
        ? obj.state
        : undefined;
  const state = mapBambooState(lifeCycleState, buildState);

  const startedAt = parseIsoTimestampMs(obj.buildStartedTime);
  const finishedAt = parseIsoTimestampMs(obj.buildCompletedTime);

  const rawDurationMs = parseNonNegInt(obj.buildDuration);
  const rawDurationSec = parseNonNegInt(obj.buildDurationInSeconds);
  const durationMs =
    rawDurationMs !== null && rawDurationMs > 0
      ? rawDurationMs
      : rawDurationSec !== null && rawDurationSec > 0
        ? rawDurationSec * 1000
        : startedAt !== null && finishedAt !== null && finishedAt >= startedAt
          ? finishedAt - startedAt
          : null;

  let progressPct: number | null = null;
  if (typeof obj.progress === 'object' && obj.progress !== null) {
    const progress = obj.progress as Record<string, unknown>;
    if (
      progress.isValid !== false &&
      typeof progress.percentageCompleted === 'number' &&
      Number.isFinite(progress.percentageCompleted)
    ) {
      const pct = Math.round(progress.percentageCompleted * 100);
      progressPct = Math.max(0, Math.min(100, pct));
    }
  }

  const rawRev = typeof obj.vcsRevisionKey === 'string' ? obj.vcsRevisionKey.trim() : '';
  const vcsRevisionKey = HEX_40_RE.test(rawRev) ? rawRev.toLowerCase() : null;

  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const ciUrl = `${base}/browse/${encodeURIComponent(rawKey)}`;

  return {
    run: {
      connectionId,
      kind: 'bamboo',
      ciBaseUrl: base,
      buildKey: rawKey,
      planKey,
      buildNumber,
      state,
      ciUrl,
      startedAt,
      finishedAt,
      durationMs,
      ...(progressPct !== null ? { progressPct } : {}),
    },
    vcsRevisionKey,
  };
}

/** Parse a Bamboo `{ results: { result: [...] } }` list envelope. */
export function parseBambooResultList(
  raw: unknown,
  normalizedBaseUrl: string,
  connectionId: string,
): BambooParsedBuild[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const results = (raw as Record<string, unknown>).results;
  if (typeof results !== 'object' || results === null) return [];
  const items = (results as Record<string, unknown>).result;
  if (!Array.isArray(items)) return [];
  const out: BambooParsedBuild[] = [];
  for (const item of items) {
    const parsed = parseBambooResultItem(item, normalizedBaseUrl, connectionId);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function buildAbortSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal;
}

async function fetchBambooJson(
  url: string,
  token: string,
  opts: BambooRequestOptions = {},
): Promise<unknown> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BAMBOO_FETCH_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: buildAbortSignal(timeoutMs, opts.signal),
    });
  } catch (err) {
    const aborted =
      err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
    throw new BambooHttpError(
      aborted ? 'Request to Bamboo timed out.' : 'Could not reach Bamboo server.',
      0,
      true,
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new BambooHttpError(`Bamboo rejected the access token (HTTP ${res.status}).`, res.status, false);
  }
  if (res.status === 404) {
    throw new BambooHttpError('Bamboo endpoint or build result not found (HTTP 404).', 404, false);
  }
  if (res.status === 429 || res.status >= 500) {
    throw new BambooHttpError(`Bamboo returned HTTP ${res.status}.`, res.status, true);
  }
  if (!res.ok) {
    throw new BambooHttpError(`Bamboo returned HTTP ${res.status}.`, res.status, false);
  }

  try {
    return await res.json();
  } catch {
    throw new BambooHttpError('Bamboo returned invalid JSON.', res.status, false);
  }
}

/**
 * Test Bamboo connectivity & PAT validity via `GET /rest/api/latest/info`
 * (PA-258 §2.6: returns `{ version, buildNumber, state }` on 200 and 401 on
 * invalid/missing PAT).
 */
export async function testBambooConnection(
  normalizedBaseUrl: string,
  token: string,
  opts: BambooRequestOptions = {},
): Promise<BambooTestOutcome> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url = `${base}/rest/api/latest/info`;
  try {
    const raw = await fetchBambooJson(url, token, opts);
    const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : null;
    const state = typeof obj.state === 'string' && obj.state.trim() ? obj.state.trim() : null;
    const detail = [version ? `Bamboo ${version}` : 'Bamboo', state ? `(${state})` : null]
      .filter(Boolean)
      .join(' ');
    return { ok: true, message: `Connected to ${detail}.`, serverVersion: version };
  } catch (err) {
    const message = err instanceof BambooHttpError ? err.message : 'Bamboo connection test failed.';
    return { ok: false, message, serverVersion: null };
  }
}

/**
 * Active server-wide sweep (1 request per Bamboo connection per poll tick).
 * Covers Pending, Queued, and InProgress builds across all top-level plans.
 */
export async function fetchBambooActiveResults(
  normalizedBaseUrl: string,
  token: string,
  connectionId: string,
  opts: BambooRequestOptions = {},
): Promise<BambooParsedBuild[]> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url =
    `${base}/rest/api/latest/result` +
    '?includeAllStates=true&lifeCycleState=Pending,Queued,InProgress&expand=results.result&max-results=50';
  const raw = await fetchBambooJson(url, token, opts);
  return parseBambooResultList(raw, base, connectionId);
}

/**
 * Tracked build follow-up once `buildResultKey` is known.
 * Captures `InProgress` → `Finished`/`NotBuilt` transitions and `progress`.
 */
export async function fetchBambooBuildResult(
  normalizedBaseUrl: string,
  token: string,
  connectionId: string,
  buildResultKey: string,
  opts: BambooRequestOptions = {},
): Promise<BambooParsedBuild | null> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url = `${base}/rest/api/latest/result/${encodeURIComponent(buildResultKey)}`;
  try {
    const raw = await fetchBambooJson(url, token, opts);
    return parseBambooResultItem(raw, base, connectionId);
  } catch (err) {
    if (err instanceof BambooHttpError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

/**
 * Changeset lookup across all plans (including branch plans) triggered by `sha`.
 */
export async function fetchBambooByChangeset(
  normalizedBaseUrl: string,
  token: string,
  connectionId: string,
  sha: string,
  opts: BambooRequestOptions = {},
): Promise<BambooParsedBuild[]> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url = `${base}/rest/api/latest/result/byChangeset/${encodeURIComponent(sha)}?expand=results.result`;
  try {
    const raw = await fetchBambooJson(url, token, opts);
    return parseBambooResultList(raw, base, connectionId);
  } catch (err) {
    if (err instanceof BambooHttpError && err.status === 404) {
      return [];
    }
    throw err;
  }
}

/**
 * Fallback checkout-changeset lookup for zero-diff re-runs and initial branch
 * pushes where `byChangeset` returns empty (BAM-17147, PA-258 §2.1).
 */
export async function fetchBambooByCheckoutChangeset(
  normalizedBaseUrl: string,
  token: string,
  connectionId: string,
  sha: string,
  opts: BambooRequestOptions = {},
): Promise<BambooParsedBuild[]> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url = `${base}/rest/api/latest/result/byCheckoutChangeset/${encodeURIComponent(sha)}?expand=results.result`;
  try {
    const raw = await fetchBambooJson(url, token, opts);
    return parseBambooResultList(raw, base, connectionId);
  } catch (err) {
    if (err instanceof BambooHttpError && err.status === 404) {
      return [];
    }
    throw err;
  }
}
