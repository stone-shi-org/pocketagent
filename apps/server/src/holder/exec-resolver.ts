import type { ExecutableCandidate } from '../agents/registry.js';
import { usageProbeCwd } from '../usage/probe-cwd.js';

export interface HolderCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  startError: string | null;
}

export type HolderOneShotFn = (opts: {
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  label: string;
  captureCap?: number;
}) => Promise<HolderCommandResult>;

/**
 * POSIX `/bin/sh` probe script executed inside `pa-holder` (the `runner` container)
 * to discover the runner's own `$PATH`, `$HOME`, `$AGENT_IMAGE_HOME`, and every
 * executable candidate for each requested agent binary in PA-104's exact search order.
 *
 * Arguments:
 *   $1     colon-separated install-prefix bin dirs to demote to the end of search order
 *   $2..$N executable names or explicit paths to resolve
 *
 * Output lines (tab-separated):
 *   ENV\tHOME\t<value>
 *   ENV\tPATH\t<value>
 *   ENV\tAGENT_IMAGE_HOME\t<value>
 *   CAND\t<bin>\t<candidatePath>\t<realPath>
 */
const RUNNER_EXEC_PROBE_SCRIPT = [
  'set -u',
  'prefix_bins="${1:-}"',
  'shift || true',
  'printf "ENV\\tHOME\\t%s\\n" "${HOME:-}"',
  'printf "ENV\\tPATH\\t%s\\n" "${PATH:-}"',
  'printf "ENV\\tAGENT_IMAGE_HOME\\t%s\\n" "${AGENT_IMAGE_HOME:-}"',
  'resolve_real() {',
  '  p="$1"',
  '  r="$(readlink -f "$p" 2>/dev/null || true)"',
  '  if [ -n "$r" ]; then printf "%s" "$r"; else printf "%s" "$p"; fi',
  '}',
  'norm_dir() {',
  '  d="$1"',
  '  while [ "${d%/}" != "$d" ] && [ "$d" != "/" ]; do d="${d%/}"; done',
  '  printf "%s" "$d"',
  '}',
  'in_list() {',
  '  needle="$1"; haystack="$2"',
  '  old_ifs="$IFS"; IFS=":"',
  '  for item in $haystack; do',
  '    [ -z "$item" ] && continue',
  '    if [ "$(norm_dir "$item")" = "$needle" ]; then IFS="$old_ifs"; return 0; fi',
  '  done',
  '  IFS="$old_ifs"; return 1',
  '}',
  'h="${HOME:-}"',
  'official=""',
  'if [ -n "$h" ]; then',
  '  official="$h/.opencode/bin:$h/.local/bin:$h/.pi/agent/bin"',
  'fi',
  'demoted=""',
  'old_ifs="$IFS"; IFS=":"',
  'for d in $prefix_bins; do',
  '  [ -z "$d" ] && continue',
  '  nd="$(norm_dir "$d")"',
  '  if [ -n "$official" ] && in_list "$nd" "$official"; then continue; fi',
  '  if [ -z "$demoted" ]; then demoted="$nd"; else demoted="$demoted:$nd"; fi',
  'done',
  'IFS="$old_ifs"',
  'search_dirs=""',
  'add_dir() {',
  '  [ -z "$1" ] && return 0',
  '  nd="$(norm_dir "$1")"',
  '  if [ -n "$search_dirs" ] && in_list "$nd" "$search_dirs"; then return 0; fi',
  '  if [ -z "$search_dirs" ]; then search_dirs="$nd"; else search_dirs="$search_dirs:$nd"; fi',
  '}',
  'old_ifs="$IFS"; IFS=":"',
  'for d in $official; do add_dir "$d"; done',
  'for d in ${PATH:-}; do',
  '  [ -z "$d" ] && continue',
  '  nd="$(norm_dir "$d")"',
  '  if [ -n "$demoted" ] && in_list "$nd" "$demoted"; then continue; fi',
  '  add_dir "$nd"',
  'done',
  'IFS="$old_ifs"',
  'if [ -n "$h" ]; then add_dir "$h/.cargo/bin"; fi',
  'old_ifs="$IFS"; IFS=":"',
  'for d in $demoted; do add_dir "$d"; done',
  'IFS="$old_ifs"',
  'for bin in "$@"; do',
  '  [ -z "$bin" ] && continue',
  '  exp="$bin"',
  '  case "$exp" in "~"|"~"/*) [ -n "$h" ] && exp="$h${exp#\\~}" ;; esac',
  '  case "$exp" in',
  '    */*)',
  '      if [ -f "$exp" ] && [ -x "$exp" ]; then',
  '        rp="$(resolve_real "$exp")"',
  '        printf "CAND\\t%s\\t%s\\t%s\\n" "$bin" "$exp" "$rp"',
  '      fi',
  '      ;;',
  '    *)',
  '      old_ifs="$IFS"; IFS=":"',
  '      for dir in $search_dirs; do',
  '        [ -z "$dir" ] && continue',
  '        cand="$dir/$exp"',
  '        if [ -f "$cand" ] && [ -x "$cand" ]; then',
  '          rp="$(resolve_real "$cand")"',
  '          printf "CAND\\t%s\\t%s\\t%s\\n" "$bin" "$cand" "$rp"',
  '        fi',
  '      done',
  '      IFS="$old_ifs"',
  '      ;;',
  '  esac',
  'done',
].join('\n');

export interface RunnerEnvSnapshot {
  home: string | null;
  path: string | null;
  agentImageHome: string | null;
}

/**
 * PA-293: Caches executable resolution results and environment metadata from
 * inside the `pa-holder` runner environment (e.g. the `runner` Docker container).
 *
 * Refreshed on server boot, on `POST /api/agents/refresh`, and immediately after
 * any `AgentInstallService` install/update/remove job so `GET /api/agents`,
 * `agentBinaryReport`, probes, and session launches always agree on what the
 * runner container will actually execute (including image-baked copies under
 * `/opt/pocketagent-agents` which differ between container tags).
 */
export class RunnerExecutableResolver {
  private env: RunnerEnvSnapshot = { home: null, path: null, agentImageHome: null };
  private candidatesByBin = new Map<string, ExecutableCandidate[]>();
  private probed = false;

  get isProbed(): boolean {
    return this.probed;
  }

  getEnv(): RunnerEnvSnapshot {
    return { ...this.env };
  }

  clear(): void {
    this.probed = false;
    this.env = { home: null, path: null, agentImageHome: null };
    this.candidatesByBin.clear();
  }

  /**
   * Returns cached candidates for `bin` if `bin` was probed in the runner,
   * or `null` if no runner snapshot is available for `bin`.
   */
  findCandidates(bin: string): ExecutableCandidate[] | null {
    if (!this.probed) return null;
    const found = this.candidatesByBin.get(bin);
    return found !== undefined ? [...found] : null;
  }

  resolve(bin: string): string | null | undefined {
    const cands = this.findCandidates(bin);
    if (cands === null) return undefined;
    return cands[0]?.path ?? null;
  }

  /**
   * Queries the runner via `pa-holder` (`mode: 'pipe'`) for every requested
   * executable in `bins`, replacing the cached snapshot atomically on success.
   */
  async refresh(
    runOneShot: HolderOneShotFn,
    bins: readonly string[],
    installPrefixBins: readonly string[],
    timeoutMs = 5_000,
  ): Promise<boolean> {
    const uniqueBins = [...new Set(bins.map((b) => b.trim()).filter(Boolean))];
    const prefixArg = installPrefixBins.filter(Boolean).join(':');
    const result = await runOneShot({
      argv: ['/bin/sh', '-c', RUNNER_EXEC_PROBE_SCRIPT, '--', prefixArg, ...uniqueBins],
      cwd: usageProbeCwd(),
      // Deliberately omit `env` so pa-holder inherits the runner's own PATH, HOME, and AGENT_IMAGE_HOME!
      timeoutMs,
      label: 'pa:probe:executables',
      captureCap: 256 * 1024,
    });

    if (result.startError !== null || result.timedOut || result.exitCode !== 0) {
      return false;
    }

    const nextEnv: RunnerEnvSnapshot = { home: null, path: null, agentImageHome: null };
    const nextMap = new Map<string, ExecutableCandidate[]>();
    for (const bin of uniqueBins) {
      nextMap.set(bin, []);
    }

    for (const rawLine of result.stdout.split(/\r?\n/)) {
      if (!rawLine) continue;
      const parts = rawLine.split('\t');
      if (parts[0] === 'ENV' && parts.length >= 3) {
        const key = parts[1];
        const val = parts.slice(2).join('\t').trim();
        if (key === 'HOME') nextEnv.home = val || null;
        else if (key === 'PATH') nextEnv.path = val || null;
        else if (key === 'AGENT_IMAGE_HOME') nextEnv.agentImageHome = val || null;
      } else if (parts[0] === 'CAND' && parts.length >= 4) {
        const bin = parts[1]!;
        const candPath = parts[2]!;
        const realPath = parts[3]!;
        const list = nextMap.get(bin) ?? [];
        list.push({ path: candPath, realPath, shim: false });
        nextMap.set(bin, list);
      }
    }

    this.env = nextEnv;
    this.candidatesByBin = nextMap;
    this.probed = true;
    return true;
  }
}
