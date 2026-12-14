import {
  FORGEJO_REPO_RE,
  type CiBuildRun,
  type CiBuildState,
  type CiConnectionSummary,
} from '@pocketagent/protocol';
import { readBoundedTailText } from './failure-logs.js';

/**
 * PA-260: Forgejo 15.0.12 Actions REST client, remote matcher, and redacted
 * response mapper.
 *
 * Implements the single-endpoint lookup strategy and Forgejo 15.0.12 traps
 * verified in PA-258 (`docs/build-watch-phase0-findings.md` §1):
 *
 * - Lookup endpoint:
 *   `GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10`
 *   with `Authorization: token <PAT>` (scope: `read:repository`, non-public-only).
 *   We deliberately avoid `/commits/{sha}/statuses` because Forgejo's
 *   `toCommitStatus` collapses `waiting`/`running` into `"pending"` and
 *   `failure`/`cancelled` into `"failure"`.
 * - Connection test:
 *   1. `GET /api/v1/version` (verifies Forgejo instance & version)
 *   2. `GET /api/v1/user/repos?limit=1` with `Authorization: token <PAT>`
 *      (verifies token validity and `read:repository` scope without requiring
 *      `read:user`).
 * - Epoch-zero timestamps: Forgejo serializes unset `started`/`stopped` as
 *   `"1970-01-01T00:00:00Z"` (or TZ equivalent where `Date.parse(v) === 0`),
 *   never `null`; only timestamps with `ms > 0` are treated as set.
 * - Nanosecond duration: `duration` is a Go `time.Duration` integer in
 *   nanoseconds (`42_000_000_000` = 42 s); converted to milliseconds.
 * - SSH host mismatch (PA-258 §1.5): matches a push's remote hostname against
 *   either `new URL(connection.baseUrl).hostname` or `connection.sshHost`
 *   (case-insensitive), parsing `ssh://[user@]host[:port]/owner/repo[.git]`,
 *   SCP `[user@]host:owner/repo[.git]`, and `https?://host[:port]/owner/repo[.git]`.
 *
 * Security invariants:
 * - Immediately discard untrusted `title` and `event_payload` (commit subject
 *   and serialized webhook JSON) — never store, return, or log them.
 * - Never include the access token or raw response bodies in thrown errors or
 *   returned values.
 */

export const DEFAULT_FORGEJO_FETCH_TIMEOUT_MS = 10_000;

export interface ForgejoRequestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ForgejoParsedRemote {
  /** Normalized lowercase hostname extracted from the Git remote URL. */
  host: string;
  owner: string;
  repo: string;
  /** Validated `<owner>/<repo>` string matching `FORGEJO_REPO_RE`. */
  fullName: string;
}

export interface ForgejoParsedRun {
  run: CiBuildRun;
  commitSha: string | null;
  /** Branch/ref name from `prettyref` (used only in-memory for same-SHA disambiguation, never stored). */
  branchRef: string | null;
}

export interface ForgejoTestOutcome {
  ok: boolean;
  message: string;
  serverVersion: string | null;
}

export interface ForgejoFailureLogResult {
  jobs: string[];
  text: string;
  upstreamTruncated: boolean;
}

export class ForgejoHttpError extends Error {
  override readonly name = 'ForgejoHttpError';
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const HEX_40_RE = /^[0-9a-f]{40}$/i;
const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;
const ALLOWED_REMOTE_PROTOCOLS = new Set(['http:', 'https:', 'ssh:', 'git:']);
const SCP_REMOTE_RE = /^(?:([^@/\s]+)@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(.+)$/;

/**
 * Parse a Git remote URL into `{ host, owner, repo, fullName }`, validating
 * `<owner>/<repo>` with `FORGEJO_REPO_RE`.
 *
 * Supports:
 * - `ssh://[user@]host[:port]/owner/repo[.git]` (e.g. `iqb` on port 2222)
 * - `[user@]host:owner/repo[.git]` (SCP-style SSH)
 * - `https?://[user@]host[:port]/[basePath/]owner/repo[.git]`
 * - `git://host[:port]/owner/repo[.git]`
 *
 * Returns `null` for local paths (`/tmp/remote.git`), `file://` URLs,
 * malformed remotes, or paths that do not match `FORGEJO_REPO_RE`.
 */
export function parseForgejoRemoteUrl(
  rawRemoteUrl: string | null | undefined,
  httpBasePath?: string,
): ForgejoParsedRemote | null {
  if (!rawRemoteUrl) return null;
  const trimmed = rawRemoteUrl.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('.')) return null;

  let host: string;
  let rawPath: string;
  let isHttp = false;

  if (URL_SCHEME_RE.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol)) return null;
    host = parsed.hostname.toLowerCase();
    if (!host) return null;
    rawPath = parsed.pathname;
    isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } else {
    const scp = SCP_REMOTE_RE.exec(trimmed);
    if (!scp?.[2] || !scp[3]) return null;
    // Reject single-character hosts without a user prefix (e.g. Windows drive `C:\foo`).
    if (!scp[1] && scp[2].length < 2) return null;
    host = scp[2].toLowerCase();
    rawPath = scp[3];
  }

  if (isHttp && httpBasePath) {
    const normPrefix = httpBasePath.replace(/\/+$/, '');
    if (normPrefix && rawPath.toLowerCase().startsWith(`${normPrefix.toLowerCase()}/`)) {
      rawPath = rawPath.slice(normPrefix.length);
    }
  }

  let cleaned = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (cleaned.toLowerCase().endsWith('.git')) {
    cleaned = cleaned.slice(0, -4).replace(/\/+$/, '');
  }

  if (!FORGEJO_REPO_RE.test(cleaned)) return null;
  const slashIdx = cleaned.indexOf('/');
  if (slashIdx <= 0) return null;
  const owner = cleaned.slice(0, slashIdx);
  const repo = cleaned.slice(slashIdx + 1);
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;

  return { host, owner, repo, fullName: `${owner}/${repo}` };
}

/**
 * Match a watched push's remote URL against a configured Forgejo connection.
 *
 * Matches when the remote URL parses to a valid `<owner>/<repo>` AND its
 * hostname equals either `new URL(connection.baseUrl).hostname` or
 * `connection.sshHost` (case-insensitive, PA-258 §1.5).
 */
export function matchForgejoConnection(
  remoteUrl: string | null | undefined,
  connection: Pick<CiConnectionSummary, 'baseUrl' | 'sshHost'>,
): ForgejoParsedRemote | null {
  let baseHost: string;
  let basePath: string;
  try {
    const parsedBase = new URL(connection.baseUrl);
    baseHost = parsedBase.hostname.toLowerCase();
    basePath = parsedBase.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
  if (!baseHost) return null;

  const remote = parseForgejoRemoteUrl(remoteUrl, basePath || undefined);
  if (!remote) return null;

  const sshHost = connection.sshHost?.trim().toLowerCase() || null;
  if (remote.host === baseHost || (sshHost !== null && remote.host === sshHost)) {
    return remote;
  }
  return null;
}

/**
 * Map Forgejo 15.0.12 `ActionRun.status` to PA-257's canonical `CiBuildState`
 * (verified from Forgejo `v15.0.12` `models/actions/status.go`, PA-258 §1.3).
 */
export function mapForgejoRunState(status: string | undefined): CiBuildState {
  switch (status?.trim().toLowerCase()) {
    case 'waiting':
    case 'blocked':
      return 'queued';
    case 'running':
      return 'running';
    case 'success':
      return 'passed';
    case 'failure':
      return 'failed';
    case 'cancelled':
    case 'skipped':
      // `skipped` is a neutral terminal state — never mark it failed.
      return 'cancelled';
    case 'unknown':
    default:
      return 'waiting';
  }
}

/**
 * Parse a Forgejo RFC3339 timestamp string into epoch ms.
 *
 * CRITICAL (PA-258 §1.3): Forgejo serializes unset `started`/`stopped` values
 * as Unix epoch zero (`"1970-01-01T00:00:00Z"` or TZ equivalent where
 * `Date.parse(v) === 0`), never `null`. Treat `<= 0` as unset (`null`).
 */
function parseForgejoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Convert Forgejo's Go `time.Duration` integer (nanoseconds) into milliseconds.
 */
function parseForgejoDurationMs(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(raw / 1_000_000);
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return null;
  return raw;
}

function cleanWorkflowId(raw: unknown): string {
  if (typeof raw !== 'string') return 'workflow';
  const trimmed = raw.trim();
  if (!trimmed) return 'workflow';
  const m = /(?:\.forgejo|\.gitea|\.github)\/workflows\/(.+)$/i.exec(trimmed);
  const cleaned = (m?.[1] ?? trimmed)
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || 'workflow';
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Parse a single Forgejo `ActionRun` object into a redacted `CiBuildRun`.
 *
 * Only structured IDs, workflow filename, run number, status, timestamps,
 * nanosecond duration, and validated run URL are extracted. Untrusted `title`
 * and `event_payload` (which carry commit messages / raw push JSON) are
 * discarded immediately and never leave this function.
 */
export function parseForgejoRunItem(
  raw: unknown,
  normalizedBaseUrl: string,
  connectionId: string,
  owner: string,
  repo: string,
): ForgejoParsedRun | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.status !== 'string' || !obj.status.trim()) return null;

  const workflow = cleanWorkflowId(obj.workflow_id);
  const buildNumber =
    parsePositiveInt(obj.index_in_repo) ?? parsePositiveInt(obj.run_number);
  const externalRunId = parsePositiveInt(obj.id);

  // PA-260 display key: `<repo> · <workflow file>` plus `#<runNumber>` when available.
  const buildKey =
    buildNumber !== null ? `${repo} · ${workflow} #${buildNumber}` : `${repo} · ${workflow}`;
  const planKey = `${owner}/${repo}:${workflow}`;

  const state = mapForgejoRunState(obj.status);
  const startedAt = parseForgejoTimestampMs(obj.started);
  const finishedAt = parseForgejoTimestampMs(obj.stopped);

  const durationFromField = parseForgejoDurationMs(obj.duration);
  const durationMs =
    durationFromField !== null
      ? durationFromField
      : startedAt !== null && finishedAt !== null && finishedAt >= startedAt
        ? finishedAt - startedAt
        : null;

  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const fallbackCiUrl =
    buildNumber !== null
      ? `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${buildNumber}`
      : `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions`;
  const ciUrl = sanitizeHttpUrl(obj.html_url) ?? fallbackCiUrl;

  const rawSha = typeof obj.commit_sha === 'string' ? obj.commit_sha.trim() : '';
  const commitSha = HEX_40_RE.test(rawSha) ? rawSha.toLowerCase() : null;

  const rawPrettyRef = typeof obj.prettyref === 'string' ? obj.prettyref.trim() : '';
  const branchRef = rawPrettyRef.replace(/^refs\/heads\//, '') || null;

  return {
    run: {
      connectionId,
      kind: 'forgejo',
      ciBaseUrl: base,
      buildKey,
      planKey,
      buildNumber,
      state,
      ciUrl,
      startedAt,
      finishedAt,
      durationMs,
      ...(externalRunId !== null ? { externalRunId: String(externalRunId) } : {}),
    },
    commitSha,
    branchRef,
  };
}

/**
 * Parse a Forgejo `ListActionRunResponse` (`{ total_count, workflow_runs: [...] }`).
 */
export function parseForgejoRunList(
  raw: unknown,
  normalizedBaseUrl: string,
  connectionId: string,
  owner: string,
  repo: string,
  expectedSha?: string,
): ForgejoParsedRun[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const runs = (raw as Record<string, unknown>).workflow_runs;
  if (!Array.isArray(runs)) return [];

  const wantSha = expectedSha?.trim().toLowerCase();
  const out: ForgejoParsedRun[] = [];
  for (const item of runs) {
    const parsed = parseForgejoRunItem(item, normalizedBaseUrl, connectionId, owner, repo);
    if (parsed === null) continue;
    if (wantSha && parsed.commitSha !== null && parsed.commitSha !== wantSha) continue;
    out.push(parsed);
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

async function fetchForgejoJson(
  url: string,
  token: string | null,
  opts: ForgejoRequestOptions = {},
): Promise<unknown> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FORGEJO_FETCH_TIMEOUT_MS;

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (token !== null) {
    // Canonical Forgejo PAT header per live Swagger spec (PA-258 §1.4).
    headers.Authorization = `token ${token}`;
  }

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: buildAbortSignal(timeoutMs, opts.signal),
    });
  } catch (err) {
    const aborted =
      err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
    throw new ForgejoHttpError(
      aborted ? 'Request to Forgejo timed out.' : 'Could not reach Forgejo server.',
      0,
      true,
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new ForgejoHttpError(
      `Forgejo rejected the access token (HTTP ${res.status}). Check that the PAT is valid and has read:repository scope.`,
      res.status,
      false,
    );
  }
  if (res.status === 404) {
    throw new ForgejoHttpError('Forgejo endpoint or repository not found (HTTP 404).', 404, false);
  }
  if (res.status === 429 || res.status >= 500) {
    throw new ForgejoHttpError(`Forgejo returned HTTP ${res.status}.`, res.status, true);
  }
  if (!res.ok) {
    throw new ForgejoHttpError(`Forgejo returned HTTP ${res.status}.`, res.status, false);
  }

  try {
    return await res.json();
  } catch {
    throw new ForgejoHttpError('Forgejo returned invalid JSON.', res.status, false);
  }
}

/**
 * Test Forgejo connectivity & PAT validity (PA-258 §1.4):
 * 1. `GET /api/v1/version` confirms the endpoint is a Forgejo server and reads its version.
 * 2. `GET /api/v1/user/repos?limit=1` with `Authorization: token <PAT>` verifies
 *    authentication and the `read:repository` scope (without requiring `read:user`).
 */
export async function testForgejoConnection(
  normalizedBaseUrl: string,
  token: string,
  opts: ForgejoRequestOptions = {},
): Promise<ForgejoTestOutcome> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  let version: string | null = null;

  try {
    const versionRaw = await fetchForgejoJson(`${base}/api/v1/version`, null, opts);
    const versionObj =
      typeof versionRaw === 'object' && versionRaw !== null
        ? (versionRaw as Record<string, unknown>)
        : {};
    version =
      typeof versionObj.version === 'string' && versionObj.version.trim()
        ? versionObj.version.trim()
        : null;
    if (version === null) {
      return {
        ok: false,
        message: 'Server did not return a Forgejo version at /api/v1/version.',
        serverVersion: null,
      };
    }

    const reposRaw = await fetchForgejoJson(`${base}/api/v1/user/repos?limit=1`, token, opts);
    if (!Array.isArray(reposRaw)) {
      return {
        ok: false,
        message: 'Forgejo returned an unexpected response from /api/v1/user/repos.',
        serverVersion: version,
      };
    }

    return {
      ok: true,
      message: `Connected to Forgejo ${version}.`,
      serverVersion: version,
    };
  } catch (err) {
    const message = err instanceof ForgejoHttpError ? err.message : 'Forgejo connection test failed.';
    return { ok: false, message, serverVersion: version };
  }
}

/**
 * Fetch Forgejo Actions workflow runs for a specific commit SHA (PA-258 §1.2).
 *
 * Uses `GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10`.
 * Returns `[]` on HTTP 404 (e.g. Actions disabled or private repo inaccessible)
 * so one missing repo never puts the whole Forgejo connection into backoff.
 */
export async function fetchForgejoRunsForCommit(
  normalizedBaseUrl: string,
  token: string,
  connectionId: string,
  owner: string,
  repo: string,
  sha: string,
  opts: ForgejoRequestOptions = {},
): Promise<ForgejoParsedRun[]> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const url =
    `${base}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs` +
    `?head_sha=${encodeURIComponent(sha.toLowerCase())}&limit=10`;
  try {
    const raw = await fetchForgejoJson(url, token, opts);
    return parseForgejoRunList(raw, base, connectionId, owner, repo, sha);
  } catch (err) {
    if (err instanceof ForgejoHttpError && err.status === 404) {
      return [];
    }
    throw err;
  }
}

const MAX_FORGEJO_FAILED_JOBS = 5;
const FORGEJO_LOGS_404_MESSAGE =
  'Forgejo did not expose Actions job logs (HTTP 404). The REST job logs API requires Forgejo 16+; open the build link in Forgejo to inspect the logs.';

export interface ForgejoJobStepDescriptor {
  number: number;
  name: string;
  status: string;
}

interface ForgejoJobDescriptor {
  id: number;
  label: string;
  status: string;
  steps: ForgejoJobStepDescriptor[];
}

const HOUSEKEEPING_STEP_NAMES = new Set(['complete job', 'set up job']);

function isHousekeepingStep(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return HOUSEKEEPING_STEP_NAMES.has(lower) || lower.startsWith('post ');
}

/**
 * PA-301: Parse `steps[]` from a Forgejo 17+ job object (`GET .../actions/jobs/{job_id}`
 * or embedded inside `/runs/{run_id}/jobs`).
 */
export function parseForgejoJobSteps(raw: unknown): ForgejoJobStepDescriptor[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' &&
        raw !== null &&
        Array.isArray((raw as Record<string, unknown>).steps)
      ? ((raw as Record<string, unknown>).steps as unknown[])
      : [];

  const out: ForgejoJobStepDescriptor[] = [];
  for (const item of arr) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    const num = parsePositiveInt(obj.number) ?? parsePositiveInt(obj.index);
    if (num === null) continue;
    const rawStatus =
      typeof obj.status === 'string' && obj.status.trim()
        ? obj.status
        : typeof obj.conclusion === 'string'
          ? obj.conclusion
          : '';
    const status = rawStatus.trim().toLowerCase();
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `step-${num}`;
    out.push({ number: num, name, status });
  }
  return out;
}

/**
 * PA-301: Select the first failing non-housekeeping step in a Forgejo job
 * (ignoring `Complete job` / `Set up job` / `Post ...` when a real failing step
 * exists). Returns `null` when no failing step is present.
 */
export function selectFailingForgejoStep(
  steps: readonly ForgejoJobStepDescriptor[],
): ForgejoJobStepDescriptor | null {
  const failed = steps.filter((s) => s.status === 'failure' || s.status === 'failed');
  if (failed.length === 0) return null;
  const realFailure = failed.find((s) => !isHousekeepingStep(s.name));
  return realFailure ?? failed[0] ?? null;
}

function parseForgejoJobList(raw: unknown): ForgejoJobDescriptor[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' &&
        raw !== null &&
        Array.isArray((raw as Record<string, unknown>).jobs)
      ? ((raw as Record<string, unknown>).jobs as unknown[])
      : [];

  const out: ForgejoJobDescriptor[] = [];
  for (const item of arr) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    const id = parsePositiveInt(obj.id);
    if (id === null) continue;
    const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `job-${id}`;
    const steps = parseForgejoJobSteps(obj);
    out.push({ id, label: name, status, steps });
  }
  return out;
}

function selectFailingForgejoJobs(jobs: readonly ForgejoJobDescriptor[]): ForgejoJobDescriptor[] {
  const failed = jobs.filter((j) => j.status === 'failure' || j.status === 'failed');
  if (failed.length > 0) return failed.slice(0, MAX_FORGEJO_FAILED_JOBS);

  const nonSuccess = jobs.filter((j) => j.status !== 'success' && j.status !== 'skipped');
  if (nonSuccess.length > 0) return nonSuccess.slice(0, MAX_FORGEJO_FAILED_JOBS);

  return jobs.slice(0, MAX_FORGEJO_FAILED_JOBS);
}

async function fetchForgejoPlainTextTail(
  url: string,
  token: string,
  opts: ForgejoRequestOptions = {},
): Promise<{ text: string; truncated: boolean }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FORGEJO_FETCH_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'text/plain',
      },
      redirect: 'error',
      signal: buildAbortSignal(timeoutMs, opts.signal),
    });
  } catch (err) {
    const aborted =
      err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
    throw new ForgejoHttpError(
      aborted ? 'Request to Forgejo timed out.' : 'Could not reach Forgejo server.',
      0,
      true,
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new ForgejoHttpError(
      `Forgejo rejected the access token (HTTP ${res.status}). Check that the PAT is valid and has read:repository scope.`,
      res.status,
      false,
    );
  }
  if (res.status === 404) {
    throw new ForgejoHttpError(FORGEJO_LOGS_404_MESSAGE, 404, false);
  }
  if (res.status === 429 || res.status >= 500) {
    throw new ForgejoHttpError(`Forgejo returned HTTP ${res.status}.`, res.status, true);
  }
  if (!res.ok) {
    throw new ForgejoHttpError(`Forgejo returned HTTP ${res.status}.`, res.status, false);
  }

  return readBoundedTailText(res);
}

/**
 * PA-262: Fetch failing job log tails for a failed Forgejo Actions workflow run.
 *
 * Official Forgejo REST API (verified from upstream Forgejo source
 * `https://codeberg.org/forgejo/forgejo/src/branch/forgejo/routers/api/v1/api.go`
 * and `routers/api/v1/repo/action.go`; introduced after Forgejo v15.0.12 in
 * Forgejo 16+):
 * 1. `GET /api/v1/repos/{owner}/{repo}/actions/runs/{run_id}/jobs`
 *    (`ListActionRunJobs`, returns `ActionRunJob[]` with `id`, `name`, `status`).
 * 2. `GET /api/v1/repos/{owner}/{repo}/actions/jobs/{job_id}/logs`
 *    (`GetActionJobLogs`, returns `text/plain; charset=utf-8`).
 *
 * Verification status: **UNVERIFIED LIVE** (no Forgejo PAT is available in this
 * environment, and `https://git.shifamily.com` currently runs Forgejo 15.0.12
 * whose live `/swagger.v1.json` does not yet expose `/actions/runs/{run_id}/jobs`
 * or `/actions/jobs/{job_id}/logs`, while `OAuth2.Verify` rejects PAT auth on
 * web log download routes). If the server answers 404, throws a clear
 * `ForgejoHttpError` noting the Forgejo 16+ requirement.
 *
 * Security invariants:
 * - Never includes the PAT, raw response body, or log text in thrown errors.
 * - Streams plaintext logs through `readBoundedTailText` with `redirect: 'error'`.
 */
export async function fetchForgejoFailureLogs(
  normalizedBaseUrl: string,
  token: string,
  owner: string,
  repo: string,
  opts: ForgejoRequestOptions & {
    runId?: string | null;
    buildNumber?: number | null;
    sha?: string | null;
  } = {},
): Promise<ForgejoFailureLogResult> {
  const base = normalizedBaseUrl.replace(/\/+$/, '');
  const encOwner = encodeURIComponent(owner);
  const encRepo = encodeURIComponent(repo);

  let resolvedRunId: string | null =
    typeof opts.runId === 'string' && /^\d+$/.test(opts.runId.trim()) ? opts.runId.trim() : null;

  // Backwards-compatibility fallback for persisted watches recorded before
  // `externalRunId` was stored: look up the numeric run `id` by `head_sha`.
  if (resolvedRunId === null && opts.sha && HEX_40_RE.test(opts.sha.trim())) {
    const runsUrl =
      `${base}/api/v1/repos/${encOwner}/${encRepo}/actions/runs` +
      `?head_sha=${encodeURIComponent(opts.sha.trim().toLowerCase())}&limit=10`;
    const runsRaw = await fetchForgejoJson(runsUrl, token, opts);
    const list =
      typeof runsRaw === 'object' &&
      runsRaw !== null &&
      Array.isArray((runsRaw as Record<string, unknown>).workflow_runs)
        ? ((runsRaw as Record<string, unknown>).workflow_runs as unknown[])
        : [];
    let fallbackId: number | null = null;
    for (const item of list) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      const id = parsePositiveInt(obj.id);
      if (id === null) continue;
      const idx = parsePositiveInt(obj.index_in_repo) ?? parsePositiveInt(obj.run_number);
      if (opts.buildNumber !== null && opts.buildNumber !== undefined && idx === opts.buildNumber) {
        resolvedRunId = String(id);
        break;
      }
      if (
        fallbackId === null &&
        typeof obj.status === 'string' &&
        mapForgejoRunState(obj.status) === 'failed'
      ) {
        fallbackId = id;
      }
    }
    if (resolvedRunId === null && fallbackId !== null) {
      resolvedRunId = String(fallbackId);
    }
  }

  if (resolvedRunId === null) {
    throw new ForgejoHttpError(
      'Could not resolve the Forgejo Actions run ID for this failed build.',
      404,
      false,
    );
  }

  const jobsUrl = `${base}/api/v1/repos/${encOwner}/${encRepo}/actions/runs/${encodeURIComponent(resolvedRunId)}/jobs`;
  let jobsRaw: unknown;
  try {
    jobsRaw = await fetchForgejoJson(jobsUrl, token, opts);
  } catch (err) {
    if (err instanceof ForgejoHttpError && err.status === 404) {
      throw new ForgejoHttpError(FORGEJO_LOGS_404_MESSAGE, 404, false);
    }
    throw err;
  }

  const allJobs = parseForgejoJobList(jobsRaw);
  const targets = selectFailingForgejoJobs(allJobs);
  if (targets.length === 0) {
    throw new ForgejoHttpError('No jobs were found for this Forgejo Actions run.', 404, false);
  }

  const sections: string[] = [];
  const jobLabels: string[] = [];
  let upstreamTruncated = false;

  for (const job of targets) {
    const jobBaseUrl = `${base}/api/v1/repos/${encOwner}/${encRepo}/actions/jobs/${encodeURIComponent(String(job.id))}`;
    const logUrl = `${jobBaseUrl}/logs`;

    // PA-301: On Forgejo 17+, inspect the job's `steps[]` to locate the first
    // failing step and fetch `.../logs?step={number}` so the 200-line tail is
    // not dominated by post-checkout / artifact-upload steps. Fall back cleanly
    // to the full job log on Forgejo 16 or when `?step=` returns 400/404/empty.
    let steps = job.steps;
    if (steps.length === 0) {
      try {
        const jobDetail = await fetchForgejoJson(jobBaseUrl, token, opts);
        steps = parseForgejoJobSteps(jobDetail);
      } catch (err) {
        if (err instanceof ForgejoHttpError && (err.status === 401 || err.status === 403)) {
          throw err;
        }
        steps = [];
      }
    }

    const failingStep = selectFailingForgejoStep(steps);
    let downloaded: { text: string; truncated: boolean } | null = null;
    let label = job.label;

    if (failingStep !== null) {
      try {
        const stepLog = await fetchForgejoPlainTextTail(
          `${logUrl}?step=${encodeURIComponent(String(failingStep.number))}`,
          token,
          opts,
        );
        if (stepLog.text.trim().length > 0) {
          downloaded = stepLog;
          label = `${job.label} / ${failingStep.name}`;
        }
      } catch (err) {
        if (err instanceof ForgejoHttpError && (err.status === 401 || err.status === 403)) {
          throw err;
        }
        // Forgejo 16 or unsupported `?step=` parameter (400/404): fall back to full job log below.
      }
    }

    if (downloaded === null) {
      downloaded = await fetchForgejoPlainTextTail(logUrl, token, opts);
    }

    if (downloaded.truncated) upstreamTruncated = true;
    jobLabels.push(label);
    if (targets.length === 1) {
      sections.push(downloaded.text);
    } else {
      sections.push(`=== Job: ${label} ===\n${downloaded.text || '(no log output returned)'}`);
    }
  }

  return {
    jobs: jobLabels,
    text: sections.join('\n\n'),
    upstreamTruncated,
  };
}
