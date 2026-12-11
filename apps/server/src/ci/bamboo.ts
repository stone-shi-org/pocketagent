import type { CiBuildRun, CiBuildState } from '@pocketagent/protocol';
import { MAX_CI_LOG_LINES, readBoundedTailText } from './failure-logs.js';

/**
 * PA-259: Atlassian Bamboo REST client & pure response mapper.
 *
 * Implements the 3-endpoint lookup strategy and state-mapping rules verified
 * live against Bamboo 12.1.8 (`docs/build-watch-phase0-findings.md` §2):
 *
 * 1. Latest-results sweep (1 req / poll / connection):
 *    `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100`
 *    (`lifeCycleState` is deliberately omitted: Bamboo 12.1.8's
 *    `RestHelper.getLifeCycleStateQueryParam` passes the raw query value to
 *    `LifeCycleState.getInstance(val)` as a single enum, returning HTTP 400 on
 *    comma-separated lists.)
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

export interface BambooFailureLogResult {
  jobs: string[];
  text: string;
  upstreamTruncated: boolean;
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
 * Test Bamboo connectivity & PAT validity:
 * 1. `GET /rest/api/latest/info` confirms server identity (`version`, `state`) and PAT auth.
 * 2. `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=1`
 *    verifies the exact build-results sweep endpoint and query syntax work with the PAT.
 */
export async function testBambooConnection(
  normalizedBaseUrl: string,
  token: string,
  opts: BambooRequestOptions = {},
): Promise<BambooTestOutcome> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const infoUrl = `${base}/rest/api/latest/info`;
  const sweepUrl =
    `${base}/rest/api/latest/result` +
    '?includeAllStates=true&expand=results.result&max-results=1';
  let version: string | null = null;
  try {
    const raw = await fetchBambooJson(infoUrl, token, opts);
    const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : null;
    const state = typeof obj.state === 'string' && obj.state.trim() ? obj.state.trim() : null;

    const sweepRaw = await fetchBambooJson(sweepUrl, token, opts);
    if (
      typeof sweepRaw !== 'object' ||
      sweepRaw === null ||
      typeof (sweepRaw as Record<string, unknown>).results !== 'object' ||
      (sweepRaw as Record<string, unknown>).results === null
    ) {
      return {
        ok: false,
        message: 'Bamboo returned an unexpected response from /rest/api/latest/result.',
        serverVersion: version,
      };
    }

    const detail = [version ? `Bamboo ${version}` : 'Bamboo', state ? `(${state})` : null]
      .filter(Boolean)
      .join(' ');
    return { ok: true, message: `Connected to ${detail}.`, serverVersion: version };
  } catch (err) {
    const message = err instanceof BambooHttpError ? err.message : 'Bamboo connection test failed.';
    return { ok: false, message, serverVersion: version };
  }
}

/**
 * Server-wide latest-results sweep (1 request per Bamboo connection per poll tick).
 *
 * Deliberately omits `lifeCycleState`: despite Bamboo's OpenAPI docs describing a
 * comma-separated filter, Bamboo 12.1.8's `ResultServiceImpl.addBuildSearchCriteria`
 * calls `RestHelper.getLifeCycleStateQueryParam` -> `LifeCycleState.getInstance(val)`
 * (single enum lookup), rejecting `Pending,Queued,InProgress` with HTTP 400.
 * Passing `includeAllStates=true` without `lifeCycleState` returns the latest result
 * per top-level plan across Pending, Queued, InProgress, Finished, and NotBuilt with
 * `vcsRevisionKey` populated — covering both in-progress and fast-finishing builds.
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
    '?includeAllStates=true&expand=results.result&max-results=100';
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

const MAX_BAMBOO_FAILED_JOBS = 5;

interface BambooJobDescriptor {
  key: string;
  label: string;
}

function extractFailedBambooJobs(raw: unknown): BambooJobDescriptor[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const stagesObj = (raw as Record<string, unknown>).stages;
  if (typeof stagesObj !== 'object' || stagesObj === null) return [];
  const stages = (stagesObj as Record<string, unknown>).stage;
  if (!Array.isArray(stages)) return [];

  const failed: BambooJobDescriptor[] = [];
  const seen = new Set<string>();

  for (const stage of stages) {
    if (typeof stage !== 'object' || stage === null) continue;
    const resultsObj = (stage as Record<string, unknown>).results;
    if (typeof resultsObj !== 'object' || resultsObj === null) continue;
    const jobs = (resultsObj as Record<string, unknown>).result;
    if (!Array.isArray(jobs)) continue;

    for (const job of jobs) {
      if (typeof job !== 'object' || job === null) continue;
      const obj = job as Record<string, unknown>;
      const buildState =
        typeof obj.buildState === 'string'
          ? obj.buildState
          : typeof obj.state === 'string'
            ? obj.state
            : '';
      if (buildState !== 'Failed') continue;

      const key =
        typeof obj.buildResultKey === 'string' && obj.buildResultKey.trim()
          ? obj.buildResultKey.trim()
          : typeof obj.key === 'string' && obj.key.trim()
            ? obj.key.trim()
            : null;
      if (!key || !BUILD_KEY_RE.test(key) || seen.has(key)) continue;
      seen.add(key);

      const planObj =
        typeof obj.plan === 'object' && obj.plan !== null ? (obj.plan as Record<string, unknown>) : null;
      const name =
        typeof obj.planName === 'string' && obj.planName.trim()
          ? obj.planName.trim()
          : typeof planObj?.shortName === 'string' && planObj.shortName.trim()
            ? planObj.shortName.trim()
            : null;
      failed.push({ key, label: name ? `${key} (${name})` : key });
      if (failed.length >= MAX_BAMBOO_FAILED_JOBS) return failed;
    }
  }

  return failed;
}

function extractBambooLogLines(raw: unknown): {
  lines: string[];
  truncated: boolean;
  logFileUrls: string[];
} {
  if (typeof raw !== 'object' || raw === null) {
    return { lines: [], truncated: false, logFileUrls: [] };
  }
  const obj = raw as Record<string, unknown>;
  const logEntriesObj = obj.logEntries;
  const lines: string[] = [];
  let truncated = false;

  if (typeof logEntriesObj === 'object' && logEntriesObj !== null) {
    const rec = logEntriesObj as Record<string, unknown>;
    const entries = rec.logEntry;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null) continue;
        const e = entry as Record<string, unknown>;
        // Prefer `unstyledLog` (plain text): verified live on Bamboo 12.1.8
        // (`PA-PD-JOB1-231`) where `log` HTML-escapes `&` / `>` as `&amp;` / `&gt;`.
        if (typeof e.unstyledLog === 'string') {
          lines.push(e.unstyledLog);
        } else if (typeof e.log === 'string') {
          lines.push(e.log);
        }
      }
      if (typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size > lines.length) {
        truncated = true;
      }
    }
  }

  const logFileUrls: string[] = [];
  if (Array.isArray(obj.logFiles)) {
    for (const item of obj.logFiles) {
      if (typeof item === 'string' && item.trim()) {
        logFileUrls.push(item.trim());
      }
    }
  }

  return { lines, truncated, logFileUrls };
}

function isSameOriginUrl(candidate: string, baseUrl: string): string | null {
  try {
    const a = new URL(candidate);
    const b = new URL(baseUrl);
    if ((a.protocol !== 'http:' && a.protocol !== 'https:') || a.username || a.password) {
      return null;
    }
    if (a.origin.toLowerCase() !== b.origin.toLowerCase()) return null;
    return a.toString();
  } catch {
    return null;
  }
}

async function fetchBambooPlainTextTail(
  url: string,
  token: string,
  opts: BambooRequestOptions = {},
): Promise<{ text: string; truncated: boolean }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BAMBOO_FETCH_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/plain',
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
  if (!res.ok) {
    throw new BambooHttpError(`Bamboo returned HTTP ${res.status} while downloading build log.`, res.status, res.status === 429 || res.status >= 500);
  }

  return readBoundedTailText(res);
}

/**
 * PA-262: Fetch the failing job log tail for a failed Bamboo build result.
 *
 * Endpoint contract:
 * 1. `GET /rest/api/latest/result/{buildResultKey}?expand=stages.stage.results.result`
 *    (verified live against Bamboo 12.1.8 on `PA-PD-231` via Bamboo MCP) to find
 *    every job whose `buildState === "Failed"`.
 * 2. For each failed job (or `buildResultKey` directly if no stage jobs are
 *    expanded): `GET /rest/api/latest/result/{jobKey}?expand=logEntries[-200:]&max-results=200`
 *    — `stages.stage.results.result`, `expand=logEntries[-N:]`, and `unstyledLog`
 *    were verified live on Bamboo 12.1.8 (`PA-PD-JOB1-231`), while `&max-results=200`
 *    follows the official Atlassian Bamboo REST API pagination docs
 *    (https://developer.atlassian.com/server/bamboo/rest/api-group-api/) to raise
 *    Bamboo's default 25-entry page limit (unverified live directly with a raw PAT).
 * 3. If `logEntries` is empty and a same-origin `logFiles[0]` URL is present,
 *    attempts a bounded same-origin text fetch as fallback.
 *
 * Security invariants:
 * - Never logs or embeds log text or PATs in thrown errors.
 * - `redirect: 'error'` and strict same-origin validation on any `logFiles` URL.
 */
export async function fetchBambooFailureLogs(
  normalizedBaseUrl: string,
  token: string,
  buildResultKey: string,
  opts: BambooRequestOptions & { maxLines?: number } = {},
): Promise<BambooFailureLogResult> {
  const key = buildResultKey.trim();
  if (!key || !BUILD_KEY_RE.test(key)) {
    throw new BambooHttpError('Invalid Bamboo build key.', 400, false);
  }

  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const maxLines = Math.max(1, opts.maxLines ?? MAX_CI_LOG_LINES);

  const planRaw = await fetchBambooJson(
    `${base}/rest/api/latest/result/${encodeURIComponent(key)}?expand=stages.stage.results.result`,
    token,
    opts,
  );
  const failedJobs = extractFailedBambooJobs(planRaw);
  const targets: BambooJobDescriptor[] =
    failedJobs.length > 0 ? failedJobs : [{ key, label: key }];

  const perJobLineCap =
    targets.length > 1 ? Math.max(40, Math.floor(maxLines / targets.length)) : maxLines;

  const sections: string[] = [];
  const jobLabels: string[] = [];
  let upstreamTruncated = false;

  for (const job of targets) {
    const jobUrl =
      `${base}/rest/api/latest/result/${encodeURIComponent(job.key)}` +
      `?expand=${encodeURIComponent(`logEntries[-${perJobLineCap}:]`)}&max-results=${perJobLineCap}`;
    const jobRaw = await fetchBambooJson(jobUrl, token, opts);
    const extracted = extractBambooLogLines(jobRaw);
    if (extracted.truncated) upstreamTruncated = true;

    let jobText = extracted.lines.join('\n');
    if (!jobText.trim() && extracted.logFileUrls.length > 0) {
      const safeFileUrl = isSameOriginUrl(extracted.logFileUrls[0]!, base);
      if (safeFileUrl) {
        try {
          const downloaded = await fetchBambooPlainTextTail(safeFileUrl, token, opts);
          jobText = downloaded.text;
          if (downloaded.truncated) upstreamTruncated = true;
        } catch {
          // Best-effort fallback only — `download/*/build_logs/*` may require
          // browser cookies on some Bamboo instances.
        }
      }
    }

    jobLabels.push(job.label);
    if (targets.length === 1) {
      sections.push(jobText);
    } else {
      sections.push(`=== Job: ${job.label} ===\n${jobText || '(no log entries returned)'}`);
    }
  }

  return {
    jobs: jobLabels,
    text: sections.join('\n\n'),
    upstreamTruncated,
  };
}
