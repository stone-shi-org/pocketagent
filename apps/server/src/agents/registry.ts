import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isCustomClaudeProviderId, type AgentInfo } from '@pocketagent/protocol';
import type { AgentAdapter } from './types.js';
import { createShellAdapter } from './shell.js';
import { createClaudeAdapter } from './claude.js';
import { createAgyAdapter } from './agy.js';
import { createOpencodeAdapter } from './opencode.js';
import { createCodexAdapter } from './codex.js';
import { createPiAdapter } from './pi.js';
import { createClaudeProviderAdapter, modelListFrom } from './claude-provider.js';

/**
 * One custom Claude provider, resolved far enough to build an adapter from.
 *
 * Declared here rather than in `custom-providers-store.ts` so the dependency
 * runs one way only: the store imports the registry (it has to, it keeps the
 * registry in sync), and the registry must not import the store back.
 *
 * `apiKey` is the *decrypted* key, or `null` when it could not be decrypted —
 * a wrong or missing `POCKETAGENT_SETTINGS_ENC_KEY`. Null is registered rather
 * than skipped, so the provider still appears (greyed out, via
 * `isAvailable()`'s existing key check) instead of vanishing from the roster
 * while its row is plainly still there in Settings.
 */
export interface CustomClaudeProviderRegistration {
  /** Full agent id, `custom-claude:<...>`. */
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string | null;
  models: string[];
  defaultModel: string;
  smallModel: string | null;
  allowUnattended: boolean;
  supportsEffort?: boolean;
}

export class AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  /**
   * The `claude` binary custom providers are built against. They are the same
   * CLI as the stock adapter with an environment block in front, so the
   * registry has to remember which binary that is in order to build one after
   * boot, when `RegistryOptions` is long out of scope.
   */
  constructor(
    private readonly claudeBin: string = 'claude',
    private readonly resolveBin: (name: string) => string | null = resolveExecutable,
  ) {}

  /** PA-293: Unique binary names configured across registered adapters (for runner executable probing). */
  allBins(): string[] {
    const out = new Set<string>();
    for (const adapter of this.adapters.values()) {
      if (adapter.bin) out.add(adapter.bin);
    }
    return [...out];
  }

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  /**
   * The adapters themselves, in `list()`'s order.
   *
   * `list()` returns the browser-facing projection, which deliberately drops
   * the server-internal fields (`structuredKind`, `requiresAttendedUse`,
   * `authProbe`). PA-68's authentication probe needs one of those, so it needs
   * the adapters rather than their projection — kept read-only, and in the
   * same order, so a caller iterating this sees the picker's ordering too.
   */
  listAdapters(): readonly AgentAdapter[] {
    return this.ordered();
  }

  /**
   * Insert or replace a user-managed Claude provider (PA-28), live.
   *
   * This is the one dynamic part of an otherwise static registry, and it is
   * what makes "add a provider in Settings and use it immediately" work: the
   * store calls this inside the same request that wrote the row, so the very
   * next `GET /api/agents` already reflects it. Replacing rather than merging,
   * because the row *is* the whole definition — an edit that dropped a model
   * from the list must not leave the old adapter's catalog behind.
   */
  registerCustomProvider(provider: CustomClaudeProviderRegistration): void {
    this.register(
      createClaudeProviderAdapter({
        id: provider.id,
        displayName: provider.name,
        description: `Claude Code running against ${provider.name}`,
        // Reads naturally in the disclosure sentence, which is the only place
        // this is used: "runs Claude Code against <label>, not Anthropic."
        providerLabel: `${provider.name} (${provider.baseUrl})`,
        bin: this.claudeBin,
        resolveBin: this.resolveBin,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: provider.defaultModel,
        smallModel: provider.smallModel,
        staticModels: modelListFrom(provider.models, provider.supportsEffort !== false),
        // The per-provider opt-in, straight through the field the route checks
        // already read (`structuredAgentProblem`). Off means the PA-19
        // behaviour exactly: refused for cron jobs and inbound webhooks.
        requiresAttendedUse: !provider.allowUnattended,
      }),
    );
  }

  /** Forget a custom provider. A no-op for an id that was never registered. */
  unregisterCustomProvider(id: string): void {
    // Guarded, so a caller passing a built-in id by mistake cannot delete a
    // real agent out of the roster for the rest of the process's life.
    if (!isCustomClaudeProviderId(id)) return;
    this.adapters.delete(id);
  }

  /**
   * `defaultModel`/`defaultEffort`/`cachedModels`/`lastRefreshAt`/
   * `lastRefreshOk`/`lastRefreshError` are deliberately absent here: all six
   * fields are a per-agent DB-backed cache (see `agent_defaults` in
   * db/index.ts) and this registry holds no `db` reference. `GET /api/agents`
   * (and `POST /api/agents/refresh`, which answers the same shape) — the only
   * consumers — merge them in at the route layer, the one place that already
   * has both.
   */
  list(): Omit<
    AgentInfo,
    | 'defaultModel'
    | 'defaultEffort'
    | 'cachedModels'
    | 'lastRefreshAt'
    | 'lastRefreshOk'
    | 'lastRefreshError'
    | 'setupState'
    | 'setupDetail'
    | 'lastInstallAt'
    | 'lastInstallOk'
    | 'lastInstallError'
    | 'installedVersion'
    | 'latestVersion'
    | 'hasUpdate'
    | 'resolvedPath'
    | 'officialInstall'
    | 'otherCopies'
  >[] {
    return this.ordered().map((a) => ({
      id: a.id,
      displayName: a.displayName,
      description: a.description,
      available: a.isAvailable?.() ?? true,
      transports: a.transports,
      defaultTransport: a.defaultTransport,
      supportsSkipPermissions: a.supportsSkipPermissions ?? false,
      forcesSkipPermissions: a.forcesSkipPermissions ?? false,
      staticModels: a.staticModels ?? [],
      providerDisclosure: a.providerDisclosure ?? null,
      approvalDisclosure: resolveApprovalDisclosure(a),
      binOverridden: isExplicitPath(a.bin),
    }));
  }

  /**
   * Built-ins in registration order, with custom providers spliced in
   * immediately *after* `claude` — the PA-19 ordering rule, preserved now that
   * a provider can arrive long after boot instead of during it. Together in
   * the picker so the family reads as one, but never before stock `claude`:
   * `ComposerPage` defaults to the first available agent, and a provider must
   * not become the default flavour for new chats just by existing.
   */
  private ordered(): AgentAdapter[] {
    const all = [...this.adapters.values()];
    const custom = all
      .filter((a) => isCustomClaudeProviderId(a.id))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    if (custom.length === 0) return all;
    const builtIn = all.filter((a) => !isCustomClaudeProviderId(a.id));
    const afterClaude = builtIn.findIndex((a) => a.id === 'claude') + 1;
    return [...builtIn.slice(0, afterClaude), ...custom, ...builtIn.slice(afterClaude)];
  }
}

export interface RegistryOptions {
  shell: string;
  claudeBin: string;
  agyBin: string;
  opencodeBin: string;
  codexBin: string;
  piBin: string;
  /** PA-293: Optional runner-aware executable resolver (defaults to local `resolveExecutable`). */
  resolveExecutable?: (name: string) => string | null;
}

/** Resolve static or dynamic `approvalDisclosure` from an adapter. */
export function resolveApprovalDisclosure(adapter: AgentAdapter | undefined): string | null {
  if (!adapter?.approvalDisclosure) return null;
  if (typeof adapter.approvalDisclosure === 'function') {
    return adapter.approvalDisclosure() ?? null;
  }
  return adapter.approvalDisclosure;
}

export function createDefaultRegistry(options: RegistryOptions): AgentRegistry {
  const resolveBin = options.resolveExecutable ?? resolveExecutable;
  const registry = new AgentRegistry(options.claudeBin, resolveBin);
  registry.register(createClaudeAdapter(options.claudeBin, resolveBin));
  registry.register(createAgyAdapter(options.agyBin, resolveBin));
  registry.register(createOpencodeAdapter(options.opencodeBin, resolveBin));
  registry.register(createCodexAdapter(options.codexBin, resolveBin));
  registry.register(createPiAdapter(options.piBin, resolveBin));
  registry.register(createShellAdapter(options.shell, resolveBin));
  return registry;
}

/**
 * Minimal `node:path` surface used by executable lookup so tests on Linux can
 * inject `path.win32` without coupling to Node's full `PlatformPath`.
 */
export interface PathModule {
  readonly sep: string;
  readonly delimiter: string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
  dirname(p: string): string;
  basename(p: string): string;
  extname(p: string): string;
}

/**
 * Minimal `node:fs` surface used by executable lookup so tests on Linux can
 * map virtual Windows paths (e.g. `C:\Users\pa\...`) onto real fixture files.
 */
export interface ExecutableFs {
  accessSync(path: string, mode?: number): void;
  statSync(path: string): { isFile(): boolean };
  realpathSync(path: string): string;
}

export interface ExecutableLookupOptions {
  platform?: NodeJS.Platform;
  /** Override `process.env.PATHEXT` on `win32` (defaults to `.COM;.EXE;.BAT;.CMD`). */
  pathExt?: string;
  /** Override `node:path` (e.g. `path.win32` in unit tests on Linux). */
  pathModule?: PathModule;
  /** Override `node:fs` (e.g. for `path.win32` fixture tests on Linux). */
  fsModule?: ExecutableFs;
  /** Override `executableSearchDirs` (e.g. capability probing or unit tests). */
  searchDirs?: readonly string[];
  /** Override `process.env.PATH`. */
  envPath?: string;
  /** Override `os.homedir()`. */
  homeDir?: string;
  /** Override `%LOCALAPPDATA%` on `win32` (defaults to `process.env.LOCALAPPDATA` or `<homeDir>\\AppData\\Local`). */
  localAppData?: string;
}

export interface ExecutableCandidate {
  path: string;
  realPath: string;
  /**
   * True for `.cmd`/`.bat` shims on Windows, which cannot be spawned directly
   * without `cmd.exe /c` or `shell: true` and are returned only when no native
   * executable (`.exe`/`.com`) exists.
   */
  shim: boolean;
}

interface ResolvedLookupOptions {
  platform: NodeJS.Platform;
  pathExt: string | undefined;
  pathModule: PathModule;
  fsModule: ExecutableFs;
  searchDirs: readonly string[] | undefined;
  envPath: string;
  homeDir: string;
  localAppData: string;
}

function resolveLookupOptions(
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): ResolvedLookupOptions {
  const opts: ExecutableLookupOptions =
    typeof platformOrOpts === 'string'
      ? { ...maybeOpts, platform: platformOrOpts }
      : (platformOrOpts ?? maybeOpts ?? {});
  const pathModule = opts.pathModule ?? path;
  const homeDir = opts.homeDir ?? os.homedir();
  const localAppData =
    opts.localAppData ??
    (opts.homeDir !== undefined
      ? pathModule.join(homeDir, 'AppData', 'Local')
      : process.env.LOCALAPPDATA?.trim() || pathModule.join(homeDir, 'AppData', 'Local'));
  return {
    platform: opts.platform ?? process.platform,
    pathExt: opts.pathExt !== undefined ? opts.pathExt : process.env.PATHEXT,
    pathModule,
    fsModule: opts.fsModule ?? fs,
    searchDirs: opts.searchDirs,
    envPath: opts.envPath !== undefined ? opts.envPath : (process.env.PATH ?? ''),
    homeDir,
    localAppData,
  };
}

/**
 * Whether a configured executable names an explicit path rather than a bare
 * name to be resolved.
 *
 * The distinction is load-bearing for PA-68 rather than cosmetic: an explicit
 * path takes the early return in `resolveExecutable` below, so none of the
 * fallback directories — including the on-demand install prefix — is ever
 * consulted for that agent. An install would then succeed and stay invisible.
 * Shared with `AgentRegistry.list`'s `binOverridden` so the rule is stated
 * once. `undefined` (an adapter that declares no `bin`) is not an override.
 */
export function isExplicitPath(
  bin: string | undefined,
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): boolean {
  if (bin === undefined) return false;
  const opts = resolveLookupOptions(platformOrOpts, maybeOpts);
  const expanded = bin.startsWith('~') ? opts.pathModule.join(opts.homeDir, bin.slice(1)) : bin;
  if (expanded.includes('/') || expanded.includes('\\') || expanded.includes(opts.pathModule.sep)) {
    return true;
  }
  return opts.platform === 'win32' && /^[A-Za-z]:/.test(expanded);
}

/**
 * Where the agents' *official* installers put their launchers, in the order a
 * login shell sees them (PA-104).
 *
 * These come **before** the server's own `PATH`, and that is the fix for
 * PA-104 rather than a preference. The server has to run the same binary a
 * human gets from `bash -lc <agent>` on the same host, and the official
 * installers make that true for a login shell by prepending exactly these
 * directories (opencode's installer writes `~/.opencode/bin` into the shell
 * rc; claude's, codex's and agy's link into `~/.local/bin`; pi's managed mode
 * links into `~/.local/bin`, or `~/.pi/agent/bin` when nothing better is on
 * PATH). A service manager's `PATH` usually lacks all of them and carries
 * `/usr/bin` instead — where stale system-npm copies live (`/usr/bin/codex`
 * 0.147.0 on stone-dev01, while the official copy was 0.157.0) — so trusting
 * `PATH` first would pick the wrong copy for the same reason PA-92's
 * "install prefix first" rule did.
 *
 * `~/.opencode/bin` precedes `~/.local/bin` because that is the order the
 * installers leave in a login PATH; no agent currently installs into both.
 */
export function officialAgentBinDirs(
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): string[] {
  const { platform, pathModule: p, homeDir, localAppData } = resolveLookupOptions(platformOrOpts, maybeOpts);
  const dirs = [
    p.join(homeDir, '.opencode', 'bin'),
    p.join(homeDir, '.local', 'bin'),
    p.join(homeDir, '.pi', 'agent', 'bin'),
  ];
  if (platform === 'win32') {
    // Windows official installers for Codex (`chatgpt.com/codex/install.ps1`)
    // and Antigravity CLI (`antigravity.google/cli/install.ps1`) place their
    // visible launchers under `%LOCALAPPDATA%` rather than `%USERPROFILE%\.local\bin`
    // (PA-274). Including them here lets a running server resolve a freshly
    // installed CLI immediately without restarting to reload User registry PATH.
    dirs.push(
      p.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'),
      p.join(localAppData, 'agy', 'bin'),
    );
  }
  return dirs;
}

/**
 * The live `agentInstallPrefix`, supplied by `app.ts` after the config exists
 * (a module-level default, because `resolveExecutable` is called from adapter
 * code with no config in scope). Read on every resolution, so changing the
 * setting takes effect without a restart — the same `live: true` promise the
 * install service's own `installPrefix` closure keeps.
 */
let installPrefixes: () => string[] = () => [];

export function setAgentInstallPrefixSource(source: () => string[]): void {
  installPrefixes = source;
}

/**
 * `<prefix>/bin` for npm-method installs: `~/.npm-global/bin` always (the
 * default prefix, and where every pre-PA-104 Settings install went) plus the
 * configured `agentInstallPrefix` when it differs.
 *
 * These are searched **last**, after `PATH`, and are removed from their
 * position in `PATH` if a deployment put them there (the container image
 * used to put `~/.npm-global/bin` first). That is PA-104's "no
 * `~/.npm-global` copy may shadow the official one", stated as an ordering:
 * a copy here is found only when nothing else is, which is exactly the
 * npm-fallback case, and otherwise it is reported as an extra copy.
 */
export function installPrefixBinDirs(
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): string[] {
  const opts = resolveLookupOptions(platformOrOpts, maybeOpts);
  const { platform, pathModule: p, homeDir } = opts;
  // An operator who pointed the prefix at `~/.local` must not thereby demote
  // `~/.local/bin`, which is where the official installs live.
  const official = new Set(
    officialAgentBinDirs(opts).map((dir) => normalizeDir(dir, platform, p)),
  );
  return unique(
    [
      p.join(homeDir, '.npm-global', 'bin'),
      ...installPrefixes().map((prefix) => p.join(prefix, 'bin')),
    ],
    platform,
    p,
  ).filter((dir) => !official.has(normalizeDir(dir, platform, p)));
}

/**
 * Directories searched in addition to `PATH` for a bare executable name.
 *
 * Exported because an npm-method install prefix has to be one of these or an
 * install lands somewhere this server never looks — `GET
 * /api/agents/installable` reports that as `prefixDetectable: false`.
 * `~/.cargo/bin` is kept from before; `~/.bun/bin` and `~/.deno/bin` stay
 * absent — this list grows on evidence, not on speculation.
 */
export function agentBinSearchDirs(
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): string[] {
  const opts = resolveLookupOptions(platformOrOpts, maybeOpts);
  const { platform, pathModule: p, homeDir } = opts;
  return unique(
    [...officialAgentBinDirs(opts), p.join(homeDir, '.cargo', 'bin'), ...installPrefixBinDirs(opts)],
    platform,
    p,
  );
}

/**
 * Homebrew bin directories on macOS (`/opt/homebrew/bin` on Apple Silicon,
 * `/usr/local/bin` on Intel) (PA-126).
 *
 * `launchd` starts services with a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`),
 * and macOS's `/usr/libexec/path_helper` reads `/etc/paths` (`/usr/local/bin`,
 * `/usr/bin`, …) which omits `/opt/homebrew/bin`. When the server's `PATH`
 * carries `/usr/bin` — a real system `PATH`, not a test fixture's isolated
 * scratch directory — Homebrew's bin directories are placed ahead of `/usr/bin`
 * on `darwin` (still after `officialAgentBinDirs()`, which always win).
 */
export function darwinSystemBinDirs(
  pathDirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  p: PathModule = path,
): string[] {
  if (platform !== 'darwin') return [];
  if (!pathDirs.some((dir) => normalizeDir(dir, platform, p) === '/usr/bin')) return [];
  return ['/opt/homebrew/bin', '/usr/local/bin'];
}

/**
 * The full search order for a bare name: official locations, then `PATH`
 * (minus the install-prefix directories, plus Homebrew on `darwin`), then
 * `~/.cargo/bin`, then the install prefix. One function so resolution, the
 * "other copies" report and post-install verification cannot disagree about
 * which copy runs.
 */
export function executableSearchDirs(
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): string[] {
  const opts = resolveLookupOptions(platformOrOpts, maybeOpts);
  const { platform, pathModule: p, envPath, homeDir } = opts;
  const prefixBins = installPrefixBinDirs(opts);
  const demoted = new Set(prefixBins.map((dir) => normalizeDir(dir, platform, p)));
  const pathDirs = envPath
    .split(p.delimiter)
    .filter(Boolean)
    .filter((dir) => !demoted.has(normalizeDir(dir, platform, p)));
  return unique(
    [
      ...officialAgentBinDirs(opts),
      ...darwinSystemBinDirs(pathDirs, platform, p),
      ...pathDirs,
      p.join(homeDir, '.cargo', 'bin'),
      ...prefixBins,
    ],
    platform,
    p,
  );
}

/**
 * Re-applies the server's agent `PATH` priority inside a POSIX login shell
 * (`sh`, `bash`, `zsh`, `dash`, `ksh`) before running `command` (PA-104, PA-126).
 *
 * The Docker image achieves this with `/etc/profile.d/10-pocketagent-path.sh`
 * and `/etc/zsh/zshenv`. Neither exists on a bare-metal Linux or macOS host:
 * `/etc/profile` on Debian/Ubuntu overwrites `PATH` unconditionally, and on
 * macOS `/etc/zprofile` and `/etc/profile` run `/usr/libexec/path_helper -s`
 * (which moves `/usr/local/bin:/usr/bin:/bin` to the front of `PATH`, pushing
 * `~/.opencode/bin`, `~/.local/bin`, `~/.pi/agent/bin` and `/opt/homebrew/bin`
 * behind them), while `zsh -lc` is non-interactive and never sources
 * `~/.zshrc` (where the official installers write their `PATH` exports on
 * macOS). Prepending the high-priority directories and appending the fallback
 * directories after `-l` has finished sourcing profiles keeps `exec_command` /
 * `bash` and `resolveExecutable` in agreement on bare metal without needing
 * container-only `/etc` files.
 */
export function wrapLoginShellCommand(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  // Windows shells (pwsh/powershell/cmd, or even Git Bash where `;` is the host
  // path delimiter rather than `:`) do not source `/etc/profile` or `/etc/zprofile`,
  // and `runShellCommand` already injects `executableSearchDirs()` into `PATH`.
  if (platform === 'win32') {
    return command;
  }
  const base = path.basename(shell);
  if (!['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(base)) {
    return command;
  }
  const home = os.homedir();
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const prepend = unique([...officialAgentBinDirs(), ...darwinSystemBinDirs(pathDirs, platform)], platform);
  const append = unique([path.join(home, '.cargo', 'bin'), ...installPrefixBinDirs()], platform);
  const quote = (dirs: string[]) =>
    dirs.map((d) => `'${d.replace(/'/g, "'\\''")}'`).join(path.delimiter);
  return `export PATH=${quote(prepend)}:"$PATH":${quote(append)}\n${command}`;
}

/** Resolve a bare name against the search order above, or validate an explicit path. */
export function resolveExecutable(
  bin: string,
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): string | null {
  return findExecutableCandidates(bin, platformOrOpts, maybeOpts)[0]?.path ?? null;
}

/**
 * Every executable a bare name resolves to, in search order — the first is the
 * one that runs (PA-104). An explicit path yields at most itself.
 *
 * Deduplicated by directory, not by real path: two entries that resolve to the
 * same file are both returned, so a caller can tell "a second copy" (different
 * `realPath`) from "a second link to the same copy" and only report the first.
 *
 * On `win32`, tries `PATHEXT` extensions (default `.COM;.EXE;.BAT;.CMD`),
 * preferring `.exe` (and other native executables) over `.cmd`/`.bat` shims,
 * which are returned only when no native executable exists and marked `shim: true`.
 */
export function findExecutableCandidates(
  bin: string,
  platformOrOpts?: NodeJS.Platform | ExecutableLookupOptions,
  maybeOpts?: ExecutableLookupOptions,
): ExecutableCandidate[] {
  const opts = resolveLookupOptions(platformOrOpts, maybeOpts);
  const { platform, pathExt, pathModule: p, fsModule: fsMod, searchDirs, homeDir } = opts;
  const expanded = bin.startsWith('~') ? p.join(homeDir, bin.slice(1)) : bin;

  if (isExplicitPath(bin, opts)) {
    if (platform === 'win32') {
      const candidate = probeWin32Path(expanded, pathExt, p, fsMod, true);
      return candidate ? [candidate] : [];
    }
    return isExecutable(expanded, platform, fsMod)
      ? [withRealPath(p.resolve(expanded), false, fsMod)]
      : [];
  }

  const dirs =
    searchDirs !== undefined
      ? unique(searchDirs, platform, p)
      : executableSearchDirs(opts);

  if (platform === 'win32') {
    const nonShimFound: ExecutableCandidate[] = [];
    const shimFound: ExecutableCandidate[] = [];
    for (const dir of dirs) {
      const candidate = probeWin32Path(p.join(dir, expanded), pathExt, p, fsMod, false);
      if (!candidate) continue;
      if (candidate.shim) {
        shimFound.push(candidate);
      } else {
        nonShimFound.push(candidate);
      }
    }
    return [...nonShimFound, ...shimFound];
  }

  const found: ExecutableCandidate[] = [];
  for (const dir of dirs) {
    const candidate = p.join(dir, expanded);
    if (isExecutable(candidate, platform, fsMod)) {
      found.push(withRealPath(candidate, false, fsMod));
    }
  }
  return found;
}

const DEFAULT_WIN32_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const WIN32_SHIM_EXTENSIONS = new Set(['.bat', '.cmd']);
const DEFAULT_WIN32_EXT_SET = new Set(['.com', '.exe', '.bat', '.cmd']);

export function isWindowsShimPath(
  filePath: string,
  p: Pick<PathModule, 'extname'> = path,
): boolean {
  return WIN32_SHIM_EXTENSIONS.has(p.extname(filePath).toLowerCase());
}

export interface ExecutableSpawnSpec {
  command: string;
  args: string[];
  /**
   * True when `args` already carries a verbatim `cmd.exe /d /s /c "..."`
   * command string (Windows `.cmd`/`.bat` shims only). Native `.exe` binaries
   * and all POSIX executables are spawned directly with `false`.
   */
  windowsVerbatimArguments: boolean;
}

/**
 * Characters that cannot be safely quoted inside a `cmd.exe /d /s /c "..."`
 * invocation without risking command injection or unintended env expansion.
 */
const WIN32_CMD_UNSAFE_RE = /[\r\n\0"%!]/;

function quoteWin32CmdToken(value: string, forceQuote: boolean): string {
  if (WIN32_CMD_UNSAFE_RE.test(value)) {
    throw new Error(`Refusing to pass unsafe characters to Windows cmd.exe shim: ${JSON.stringify(value)}`);
  }
  if (forceQuote || value === '' || /[\s&|<>()^;,]/.test(value)) {
    return `"${value}"`;
  }
  return value;
}

/**
 * Turn a resolved executable + argv into the exact `{ command, args }` to hand
 * to `child_process.spawn` (PA-274).
 *
 * - On POSIX (`linux`, `darwin`) and for native Windows executables (`.exe`,
 *   `.com`): spawns `executable` directly with argv only — never through a shell.
 * - For Windows `.cmd`/`.bat` shims (e.g. `pi.cmd` from `pi.dev/install.ps1` or
 *   `npm.cmd`): Node.js >= 18.20.2 / 22+ refuses to spawn `.cmd` directly
 *   (`EINVAL`, CVE-2024-27980), so these are wrapped in `cmd.exe /d /s /c "..."`
 *   with `windowsVerbatimArguments: true` and strict character validation.
 */
/**
 * Resolves `cmd.exe` under `%SystemRoot%\System32` rather than via PATH
 * (on Windows PATH search checks the current working directory first).
 */
export function windowsCmdExePath(systemRoot?: string): string {
  const root = systemRoot || process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  return `${root.replace(/[\\/]+$/, '')}\\System32\\cmd.exe`;
}

export function buildExecutableSpawnSpec(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  p: Pick<PathModule, 'extname'> = path,
  systemRoot?: string,
): ExecutableSpawnSpec {
  if (platform !== 'win32' || !isWindowsShimPath(executable, p)) {
    return {
      command: executable,
      args: [...args],
      windowsVerbatimArguments: false,
    };
  }
  const tokens = [
    quoteWin32CmdToken(executable, true),
    ...args.map((arg) => quoteWin32CmdToken(arg, false)),
  ];
  return {
    command: windowsCmdExePath(systemRoot),
    args: ['/d', '/s', '/c', `"${tokens.join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

function parseWin32PathExt(rawPathExt: string | undefined): {
  nativeExts: string[];
  shimExts: string[];
  allSet: Set<string>;
} {
  const source = rawPathExt && rawPathExt.trim() !== '' ? rawPathExt : DEFAULT_WIN32_PATHEXT;
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const part of source.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const withDot = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    const lower = withDot.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    ordered.push(withDot);
  }
  const nativeExts: string[] = [];
  const shimExts: string[] = [];
  for (const ext of ordered) {
    if (WIN32_SHIM_EXTENSIONS.has(ext.toLowerCase())) {
      shimExts.push(ext);
    } else if (ext.toLowerCase() === '.exe') {
      nativeExts.unshift(ext);
    } else {
      nativeExts.push(ext);
    }
  }
  return { nativeExts, shimExts, allSet: seen };
}

function win32ExtVariants(ext: string): string[] {
  // On real Windows NTFS is case-insensitive, so probing lowercase `.exe` once
  // avoids extra stat calls and yields canonical lowercase filenames. On POSIX
  // hosts simulating win32 in unit tests, also probe the original/upper forms.
  if (process.platform === 'win32') {
    return [ext.toLowerCase()];
  }
  return Array.from(new Set([ext.toLowerCase(), ext, ext.toUpperCase()]));
}

function probeWin32Path(
  basePath: string,
  rawPathExt: string | undefined,
  p: PathModule,
  fsMod: ExecutableFs,
  resolveForExplicit: boolean,
): ExecutableCandidate | null {
  const pathext = parseWin32PathExt(rawPathExt);
  const existingExt = p.extname(basePath).toLowerCase();
  if (existingExt !== '' && (pathext.allSet.has(existingExt) || DEFAULT_WIN32_EXT_SET.has(existingExt))) {
    if (isExecutable(basePath, 'win32', fsMod)) {
      return withRealPath(
        resolveForExplicit ? p.resolve(basePath) : basePath,
        isWindowsShimPath(basePath, p),
        fsMod,
      );
    }
    return null;
  }

  for (const ext of pathext.nativeExts) {
    for (const variant of win32ExtVariants(ext)) {
      const candidate = `${basePath}${variant}`;
      if (isExecutable(candidate, 'win32', fsMod)) {
        return withRealPath(resolveForExplicit ? p.resolve(candidate) : candidate, false, fsMod);
      }
    }
  }
  for (const ext of pathext.shimExts) {
    for (const variant of win32ExtVariants(ext)) {
      const candidate = `${basePath}${variant}`;
      if (isExecutable(candidate, 'win32', fsMod)) {
        return withRealPath(resolveForExplicit ? p.resolve(candidate) : candidate, true, fsMod);
      }
    }
  }

  // Allow an explicit path with a non-PATHEXT extension (e.g. a custom tool)
  // while never matching extensionless POSIX wrapper scripts for bare names.
  if (resolveForExplicit && existingExt !== '' && isExecutable(basePath, 'win32', fsMod)) {
    return withRealPath(p.resolve(basePath), false, fsMod);
  }
  return null;
}

function withRealPath(candidate: string, shim: boolean, fsMod: ExecutableFs): ExecutableCandidate {
  try {
    return { path: candidate, realPath: fsMod.realpathSync(candidate), shim };
  } catch {
    return { path: candidate, realPath: candidate, shim };
  }
}

export function normalizeDir(
  dir: string,
  platform: NodeJS.Platform = process.platform,
  p: PathModule = path,
): string {
  const resolved = p.resolve(dir);
  if (platform === 'win32') {
    const trimmed =
      !/^[A-Za-z]:[/\\]$/.test(resolved) && !/^[/\\]$/.test(resolved)
        ? resolved.replace(/[/\\]+$/, '')
        : resolved;
    return trimmed.toLowerCase();
  }
  return resolved.replace(/\/+$/, '');
}

function unique(
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  p: PathModule = path,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    const key = normalizeDir(dir, platform, p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function isExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  fsMod: ExecutableFs = fs,
): boolean {
  try {
    // On Windows X_OK only checks existence (F_OK), and PATHEXT determines
    // executability. Using F_OK under win32 keeps Linux unit-test fixtures
    // faithful without requiring POSIX +x permission bits on .exe/.cmd files.
    const mode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
    fsMod.accessSync(candidate, mode);
    return fsMod.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

