import { z } from 'zod';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  AndroidPushConfigError,
  ApnsConfigError,
  DEFAULT_SESSION_MAX_LIFETIME_HOURS,
  DEFAULT_SESSION_TTL_HOURS,
  MAX_SESSION_MAX_LIFETIME_HOURS,
  parseAndroidPushEnvConfig,
  parseApnsEnvConfig,
  type AndroidPushConfig,
  type ApnsConfig,
} from '@pocketagent/node-kit';
import { parseSettingsEncKey } from '../crypto/secret-box.js';
import { parseTrustedFeedOrigins } from '../net/safe-fetch.js';
import { isValidChromeExtensionId } from '../security-headers.js';
import { parseCodeServerTarget, type CodeServerTarget } from '../code-server/target.js';
import type { ExecutableLookupOptions } from '../agents/registry.js';
import { resolveDefaultShell } from '../agents/shell.js';
import { adoptTmuxSocketProblem, processBackendProblem } from '../capabilities/host-profile.js';
import { canonicalizePath, canonicalPathKey, isContained, pathModuleFor } from '../path-identity.js';
import {
  assertWindowsDataDirAclSecure,
  defaultWindowsDataDir,
  prepareWindowsDataDir,
  WindowsDataDirAclError,
  type WindowsDataDirAclOptions,
} from './windows-acl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repo root, whether running from `src/` (tsx/strip-types) or `dist/`. */
export const REPO_ROOT = path.resolve(here, '../../../..');

dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const boolish = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return defaultValue;
      return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
    });

const intish = (defaultValue: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === '') return defaultValue;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `expected an integer between ${min} and ${max}, got ${JSON.stringify(v)}`,
        });
        return z.NEVER;
      }
      return n;
    });

const RawEnv = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: intish(8787, 1, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  POCKETAGENT_AUTH_TOKEN: z.string().optional(),
  POCKETAGENT_WORKSPACE_ROOTS: z.string().optional(),
  POCKETAGENT_ALLOWED_ORIGINS: z.string().optional(),
  /**
   * PA-340: Comma-separated exact `scheme://host[:port]` origins allowed to
   * resolve to private/loopback IPs when fetched by the Notes feed reader
   * (e.g. `http://zhihu-bridge:8090` for a Docker sidecar or LAN reverse proxy).
   * Validated strictly at boot (rejects wildcards, paths, embedded credentials,
   * and non-`http(s)` schemes). Strictly boot-time only (never in `SETTINGS_FIELDS`).
   */
  POCKETAGENT_TRUSTED_FEED_ORIGINS: z.string().optional(),

  MAX_SESSIONS: intish(10, 1, 200),
  /** PA-178: minutes before an unused shared browser is stopped; 0 = never. */
  POCKETAGENT_BROWSER_IDLE_MINUTES: intish(15, 0, 7 * 24 * 60),
  OUTPUT_BUFFER_BYTES: intish(16 * 1024 * 1024, 16 * 1024, 64 * 1024 * 1024),
  /** Seconds of no PTY output AND no attached client before auto-kill. 0 disables. */
  SESSION_IDLE_TIMEOUT: intish(0, 0, 30 * 24 * 3600),

  POCKETAGENT_SESSION_TTL_HOURS: intish(DEFAULT_SESSION_TTL_HOURS, 1, 8760),
  /** PA-223: absolute lifetime cap from session creation in hours; 0 disables the cap. */
  POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: intish(
    DEFAULT_SESSION_MAX_LIFETIME_HOURS,
    0,
    MAX_SESSION_MAX_LIFETIME_HOURS,
  ),
  POCKETAGENT_COOKIE_SECURE: z.string().optional(),
  POCKETAGENT_TRUST_PROXY: boolish(false),

  /**
   * Base URL of a code-server instance reachable from the browser, e.g.
   * `https://host/code/`. Optional: unset hides the "Open in code-server"
   * action entirely rather than defaulting to some guessed local URL, since a
   * wrong guess would silently link to nothing.
   *
   * When `POCKETAGENT_CODE_SERVER_SOCKET` (PA-228) is configured, PocketAgent
   * reverse-proxies code-server directly at `/code/` and `HostInfo.codeServerBaseUrl`
   * reports `/code/` regardless of this external URL override.
   */
  POCKETAGENT_CODE_SERVER_URL: z.string().optional(),

  /**
   * PA-228: Local code-server target proxied behind PocketAgent's browser
   * cookie auth gate at `/code/` (HTTP + WebSocket). Accepts an absolute Unix
   * socket path (preferred, e.g. `/run/user/1000/code-server.sock` or
   * `unix:///...`) or a loopback HTTP URL (`http://127.0.0.1:8080`,
   * `http://localhost:8080`, `http://[::1]:8080`). Non-loopback URLs and
   * relative paths fail boot. Boot-time only (never in `SETTINGS_FIELDS`) so
   * neither a Hub nor an MCP client can retarget `/code/` to another local
   * socket or service.
   */
  POCKETAGENT_CODE_SERVER_SOCKET: z.string().optional(),

  /**
   * Base URL of the self-hosted `live-stt` service (PA-20), e.g.
   * `http://10.100.0.50:8000` — its HTTP admin port, not its gRPC port
   * (this feature is HTTP-only; see the PA-20 implementation plan's D1).
   * Reachable only from this server, never the browser: `live-stt` has no
   * auth on its own HTTP/gRPC surface today. Optional, and unset does not
   * fail the boot — it disables the voice-input feature entirely (the mic
   * button and live-listen toggle are hidden). Set-but-invalid (not a URL)
   * does throw, so a typo reads as a boot-time configuration complaint
   * rather than a mystifying runtime fetch failure the first time someone
   * taps the mic button. Like `POCKETAGENT_CODE_SERVER_URL`, this only
   * *seeds* the value on first boot — it's a live `SETTINGS_FIELDS` entry
   * (`settings/fields.ts`), editable from Settings from then on with no
   * restart needed, and the database wins over this var forever after.
   */
  POCKETAGENT_LIVE_STT_URL: z.string().optional(),
  POCKETAGENT_LIVE_STT_MODEL: z.string().optional(),
  POCKETAGENT_LIVE_STT_TTS_MODEL: z.string().optional(),

  POCKETAGENT_SHELL: z.string().optional(),
  POCKETAGENT_CLAUDE_BIN: z.string().default('claude'),
  POCKETAGENT_AGY_BIN: z.string().default('agy'),
  POCKETAGENT_OPENCODE_BIN: z.string().default('opencode'),
  POCKETAGENT_CODEX_BIN: z.string().default('codex'),
  POCKETAGENT_PI_BIN: z.string().default('pi'),
  /**
   * Where an npm-method (fallback) agent install lands (PA-68). Since PA-104
   * official-installer agents never install here; see
   * `resolveAgentInstallPrefix`. Default `~/.npm-global`.
   */
  POCKETAGENT_AGENT_INSTALL_PREFIX: z.string().optional(),
  /**
   * Default directory on this host where new and cloned Notes vaults are
   * created. Seeded once into the `settings` table on first boot (live
   * setting, editable from Settings → Notes with no restart). Defaults to
   * `~/Notes`.
   */
  POCKETAGENT_NOTES_VAULTS_DIR: z.string().optional(),
  POCKETAGENT_WEB_DIST: z.string().optional(),

  /**
   * App-owned data root (PA-62 / PA-271). Unset is `<REPO_ROOT>/data` on POSIX
   * and `%LOCALAPPDATA%\PocketAgent` on Windows (`win32`, where the directory
   * inherits a user/SYSTEM/Administrators-only ACL); set, it relocates the
   * database and the planner's own scratch/skills roots together.
   */
  POCKETAGENT_DATA_DIR: z.string().optional(),
  /**
   * PA-271 (Windows only): explicit opt-out from the startup Windows ACL check
   * that verifies `POCKETAGENT_DATA_DIR`'s SDDL against a strict SID allowlist
   * (current user, SYSTEM, Administrators, CREATOR OWNER) and fails closed if
   * any other SID holds an allow entry or the probe cannot verify it. Ignored on POSIX.
   */
  POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL: boolish(false),

  /**
   * Base64 of 32 raw bytes, encrypting the API key of every custom Claude
   * provider at rest (PA-28). See `crypto/secret-box.ts`.
   *
   * Optional, and unset does **not** fail the boot — it disables the
   * custom-provider feature instead, because an existing deployment must not
   * stop starting because it has never generated a key. Set-but-invalid *does*
   * throw: a typo would otherwise silently disable a feature the operator
   * believes they just turned on.
   *
   * The Claude Code variants that used to be configured here as
   * `POCKETAGENT_DEEPSEEK_*` / `POCKETAGENT_OMNIROUTE_*` (PA-19) are gone from
   * this schema. Those variables are now read exactly once, from raw
   * `process.env`, by `CustomClaudeProviderStore.migrateLegacyEnvProviders` —
   * they seed a database row on first boot and are ignored forever after, so
   * they are no longer *configuration* and do not belong in the config type.
   */
  POCKETAGENT_SETTINGS_ENC_KEY: z.string().optional(),

  /**
   * Boot-time seed for the global "skip all approvals" switch. See `Config.globalSkipPermissionsDefault`.
   * Off by default; once the switch has been toggled at runtime via `PATCH
   * /api/settings`, the persisted value wins and this is ignored on later boots.
   */
  POCKETAGENT_GLOBAL_SKIP_PERMISSIONS: boolish(false),
  /** PA-110: announce this backend on the LAN over mDNS, for a Hub to discover. */
  POCKETAGENT_MDNS_ADVERTISE: boolish(false),

  POCKETAGENT_BACKEND: z.enum(['direct', 'tmux']).default('direct'),
  POCKETAGENT_PUSH_CONTACT: z.string().default('mailto:pocketagent@localhost'),
  /** PA-337: Boot-time-only APNs settings (direct `.p8` signing or stateless HTTPS relay). */
  POCKETAGENT_APNS_KEY_PATH: z.string().optional(),
  POCKETAGENT_APNS_KEY_ID: z.string().optional(),
  POCKETAGENT_APNS_TEAM_ID: z.string().optional(),
  POCKETAGENT_APNS_BUNDLE_ID: z.string().optional(),
  POCKETAGENT_APNS_MACOS_BUNDLE_ID: z.string().optional(),
  POCKETAGENT_APNS_RELAY_URL: z.string().optional(),
  /** PA-371: Boot-time-only Android push settings (FCM HTTP v1 service-account JSON or UnifiedPush/ntfy relay). */
  POCKETAGENT_FCM_SERVICE_ACCOUNT_PATH: z.string().optional(),
  POCKETAGENT_FCM_SERVICE_ACCOUNT_JSON: z.string().optional(),
  POCKETAGENT_FCM_PROJECT_ID: z.string().optional(),
  POCKETAGENT_ANDROID_PUSH_PACKAGE_ID: z.string().optional(),
  POCKETAGENT_ANDROID_PUSH_RELAY_URL: z.string().optional(),
  POCKETAGENT_ANDROID_PUSH_RELAY_TOKEN: z.string().optional(),
  POCKETAGENT_TMUX_BIN: z.string().default('tmux'),
  POCKETAGENT_TMUX_SOCKET: z.string().default('pocketagent'),
  POCKETAGENT_ADOPT_TMUX_SOCKET: z.string().default(''),

  /**
   * systemd slice to start the tmux server's own transient scope in (via
   * `systemd-run --user --scope`), instead of as a direct child of this
   * process. See `Config.tmuxSessionScopeSlice`. Empty disables it — the
   * tmux server is then just a normal child, as it always was.
   */
  /**
   * PA-214 (Page Watch Phase 0): pinned Chrome extension ID allowed to frame
   * `/embed/` via `frame-ancestors chrome-extension://<id>`. Unset keeps
   * `/embed/` unframeable (`frame-ancestors 'none'` + `X-Frame-Options: DENY`).
   */
  POCKETAGENT_EXTENSION_ID: z.string().optional(),
  /**
   * PA-278 / PA-279: Optional boot-time override for the native desktop helper
   * binary path. Never writable via HTTP settings (browser never supplies an
   * executable or argv).
   */
  POCKETAGENT_DESKTOP_HELPER_BIN: z.string().optional(),
  /**
   * PA-289: Boot-time Unix domain socket path for the `pa-holder` session
   * holder daemon (e.g. `/run/user/1000/pocketagent/holder.sock`). Strictly
   * boot-time only (never in `SETTINGS_FIELDS`, never writable over HTTP/MCP)
   * and Unix socket only (TCP/HTTP URLs and relative paths are rejected).
   * Unset or unreachable falls back to direct spawning.
   */
  POCKETAGENT_HOLDER_SOCKET: z.string().optional(),
  /**
   * PA-292: Optional boot-time override for the shipped `pa-holder` binary
   * used for automatic in-place upgrades. Strictly boot-time only (never in
   * `SETTINGS_FIELDS`, never writable over HTTP/MCP).
   */
  POCKETAGENT_HOLDER_SHIPPED_BIN: z.string().optional(),
  /**
   * PA-293: Route terminal sessions through `pa-holder` PTY mode when
   * `POCKETAGENT_BACKEND=direct`. Automatically enabled when connected to a
   * Docker `runner` container (`--image-version` present); native `tmux`
   * deployments always keep tmux. Strictly boot-time only.
   */
  POCKETAGENT_HOLDER_TERMINALS: z.enum(['true', 'false']).optional(),

  POCKETAGENT_TMUX_SESSION_SCOPE_SLICE: z.string().default(''),
});

export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  isProduction: boolean;
  host: string;
  port: number;
  logLevel: string;
  authToken: string;
  /** Canonicalized, existing, de-duplicated workspace roots. Never empty. */
  workspaceRoots: string[];
  /** null means "accept any Origin" (only permitted outside production). */
  allowedOrigins: string[] | null;
  /**
   * PA-340: Operator-configured exact `scheme://host[:port]` origins allowed
   * for private/loopback Notes feed fetches (e.g. `http://zhihu-bridge:8090`).
   * Strictly boot-time only (`POCKETAGENT_TRUSTED_FEED_ORIGINS`), never in
   * `SETTINGS_FIELDS`.
   */
  trustedFeedOrigins?: string[];
  /**
   * Every mutable, app-owned directory hangs off this one root (PA-62):
   * `pocketagent.db`, `planner-workspaces/`, `planner-skills/`. It is
   * `POCKETAGENT_DATA_DIR` when set and `<REPO_ROOT>/data` when not, and it
   * can never move into the database it names (chicken-and-egg), which is why
   * it is an env var rather than a row in `settings/fields.ts`.
   *
   * It exists as its own field, rather than being recovered from
   * `path.dirname(databasePath)` the way the planner roots used to recover it,
   * because a data root that is an implicit property of a filename is one
   * `basename` change away from silently moving two unrelated directories.
   */
  dataDir: string;
  /**
   * PA-271 (Windows only): when true, bypasses the startup Windows ACL check on
   * `dataDir` (set via `POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL=true`).
   */
  allowInsecureDataDirAcl?: boolean;
  /**
   * `<dataDir>/pocketagent.db`.
   *
   * This was deliberately *not* configurable until PA-62, on the grounds that
   * per-checkout isolation for demos and per-machine persistence for a deploy
   * were both already answered by *which checkout* the process runs from, so a
   * second knob only added a way to point two processes at one file by
   * accident. A containerised backend cannot satisfy that — the checkout is in
   * the image and the state has to outlive it — so the knob exists now, and
   * what replaces the old structural guarantee is `resolveDataDir`'s refusal to
   * put the data root inside a workspace root plus the boot log naming the root
   * that was opened. Demo scripts isolate themselves by setting the variable;
   * see CLAUDE.md.
   */
  databasePath: string;
  maxSessions: number;
  /**
   * PA-178: how long a shared browser may sit unused (no viewer, no agent
   * activity, no pending handoff) before it is closed; 0 = never. Optional so
   * hand-built test configs need not name it.
   */
  browserIdleMinutes?: number;
  outputBufferBytes: number;
  sessionIdleTimeoutSeconds: number;
  sessionTtlMs: number;
  /** PA-223: absolute lifetime cap from session creation in ms (`0` = no cap). */
  sessionMaxLifetimeMs: number;
  cookieSecure: boolean;
  trustProxy: boolean;
  /**
   * Seeds the database-backed global skip-permissions switch on first boot only.
   *
   * DANGEROUS: when that switch is on, every session bypasses approval instead
   * of routing it to the browser — the opposite of PocketAgent's default
   * per-session, off-by-default `skipPermissions` opt-in. See CLAUDE.md.
   */
  globalSkipPermissionsDefault: boolean;
  shell: string;
  claudeBin: string;
  agyBin: string;
  opencodeBin: string;
  codexBin: string;
  piBin: string;
  /** Absolute directory on-demand agent installs are written to (PA-68). */
  agentInstallPrefix: string;
  /** Default directory on this host under which new/cloned Notes vaults are created. */
  notesVaultsDir: string;
  /**
   * Key encrypting every custom Claude provider's API key at rest, or
   * `undefined` when `POCKETAGENT_SETTINGS_ENC_KEY` is unset — in which case
   * the feature is disabled (existing rows list and delete, nothing can be
   * created or edited) rather than the server refusing to start. A `Buffer`
   * rather than the raw base64 string so it is parsed and validated exactly
   * once, at boot, instead of on every encrypt.
   */
  settingsEncKey: Buffer | undefined;
  webDistPath: string;
  /** Where agent processes live. `tmux` lets them survive a server restart. */
  backend: 'direct' | 'tmux';
  tmuxBin: string;
  tmuxSocket: string;
  /**
   * Foreign tmux socket whose panes may be adopted, e.g. `default` for the
   * user's own server. Empty disables adoption.
   */
  adoptTmuxSocket: string;
  /**
   * When set, the tmux backend's server is started inside a transient
   * `systemd-run --user --scope` unit under this slice rather than as a
   * direct child of this process. Without it, the server (and everything
   * anyone later forks inside it — the whole point of a backend that
   * survives a restart) stays glued to this process's own cgroup forever,
   * across every future restart, since cgroup membership is inherited on
   * fork and nothing here ever moves a process out of it. null outside of
   * a systemd-managed deployment, where there is no such user manager to
   * delegate to.
   */
  tmuxSessionScopeSlice: string | null;
  /** VAPID `sub` claim: a mailto: or https: URL identifying this deployment. */
  pushContact: string;
  /** PA-337: Boot-time-only APNs delivery configuration (never persisted or exposed via API). */
  apns?: ApnsConfig | null;
  /** PA-371: Boot-time-only Android push delivery configuration (never persisted or exposed via API). */
  androidPush?: AndroidPushConfig | null;
  /** True when bound to something other than loopback. */
  isNetworkExposed: boolean;
  /**
   * PA-110: advertise this backend over mDNS (`_pocketagent._tcp`) so a Hub
   * on the same LAN can offer it as a one-click add. Off by default, and
   * ignored — with a warning — on a loopback bind; see `discovery/mdns.ts`.
   */
  mdnsAdvertise: boolean;
  /**
   * Base URL of a code-server instance for this machine, or null if none is
   * configured. Varies per machine, so it rides on `HostInfo` rather than a
   * global response field — see `ProjectService.host()`.
   */
  codeServerBaseUrl: string | null;
  /**
   * PA-228: Operator-configured local code-server target proxied at `/code/`
   * behind PocketAgent's browser cookie gate, or `null` when proxying is
   * disabled. Strictly boot-time (`POCKETAGENT_CODE_SERVER_SOCKET`), never in
   * `SETTINGS_FIELDS`.
   */
  codeServerTarget: CodeServerTarget | null;
  /**
   * Base URL of `live-stt`'s HTTP admin surface, or null when unset — in
   * which case PA-20's voice-input feature is disabled and the browser
   * never shows the mic button (`RuntimeSettings.liveSttUrl === ''`).
   * `POCKETAGENT_LIVE_STT_URL` only *seeds* this on first boot, the same
   * "database wins forever after" rule every other `SETTINGS_FIELDS` entry
   * follows (see `settings/fields.ts`) — it's a live, Settings-UI-editable
   * value, not a fixed one, per user feedback that it belonged there rather
   * than in `.env`.
   */
  liveSttUrl: string | null;
  /**
   * Model name for Speech-to-Text (e.g. `whisper-large-v3-turbo-q8_0`),
   * or null to use live-stt's configured default model (PA-81).
   */
  liveSttModel: string | null;
  /**
   * Model name for Text-to-Speech (e.g. `kokoro-82m-v1`, `piper-en-us`),
   * or null to use live-stt's configured default model (PA-81).
   */
  liveSttTtsModel: string | null;
  /**
   * PA-83 #1: the client-side live-listen VAD's "sensitivity" knob, 1 (least
   * sensitive) to 10 (most) — see `apps/web/src/audio/vad.ts`'s
   * `vadOptionsForSensitivity`, which is where this number is actually
   * consumed; nothing on the server reads it. There is no matching env var
   * on purpose: unlike every other `SETTINGS_FIELDS` entry, this setting was
   * never a `.env` knob to begin with (it didn't exist before this
   * Settings-page control did), so there is nothing for it to be *seeded
   * from* — `5` here is simply the literal default `loadConfig()` returns,
   * and `seedSettingsFromEnvIfNeeded` writes it into the database on first
   * boot exactly like every field that does have an env-var origin.
   */
  voiceTurnSensitivity: number;
  /**
   * PA-83 #1: trailing silence (ms) the client-side VAD waits before ending
   * a live-listen turn — the "silent time" the ticket asked about. Same
   * "config-literal-only, no env var" shape as `voiceTurnSensitivity` above.
   */
  voiceTurnSilenceMs: number;
  /**
   * PA-137: delete landed attachments older than this many days (`0` =
   * never, the default). Config-literal-only, like the voice knobs: there is
   * no env var, it is a Settings field — see `attachments/retention.ts`.
   */
  attachmentRetentionDays: number;
  /**
   * PA-84: whether a voice-enabled turn asks the model for a spoken paraphrase
   * wrapped in `<speak>` (`SPOKEN_SUMMARY_INSTRUCTION`). Same
   * "config-literal-only, no env var" shape as the two fields above.
   *
   * Off does **not** restore reading code aloud — the unspeakable parts of a
   * reply are stripped either way (`SpokenTextExtractor`'s fallback mode,
   * which is also what a model that ignores the instruction gets). This knob
   * only decides whether the prompt asks for the paraphrase at all, so it is
   * the escape hatch for "stop appending things to my prompts", not for
   * "narrate my code blocks again".
   */
  voiceSpokenSummaryEnabled: boolean;
  /**
   * PA-133: operator-declared free-text description and short slug tags
   * published on `GET /api/capabilities`. Stored in `settings`, audited on
   * write, config-literal defaults (`''` and `[]`) with no `.env` counterpart.
   */
  hostDescription: string;
  hostTags: string[];
  /**
   * PA-199: automatically re-activate interrupted turns after a server restart
   * or crash, split into human-started (`human`, `telegram`) and unattended
   * (`webhook`, `cron`, `mcp`, `subagent`). Both default on; config-literal
   * defaults with no `.env` counterpart (managed from Settings and persisted in
   * `settings`).
   */
  /**
   * PA-214: pinned Chrome extension ID permitted to frame `/embed/`, or `null`
   * when unset (in which case `/embed/` remains unframeable).
   */
  extensionId?: string | null;
  durableTurnsHumanEnabled: boolean;
  durableTurnsUnattendedEnabled: boolean;
  /**
   * PA-278 / PA-279: Boot-time path override for the native desktop helper
   * binary (`POCKETAGENT_DESKTOP_HELPER_BIN`), or `null` to auto-discover
   * under `helpers/<os>-desktop/dist/`. Never in `SETTINGS_FIELDS`.
   */
  desktopHelperBin?: string | null;
  /**
   * PA-278 / PA-279: Host-level switch enabling opt-in desktop control
   * (screen capture, UI Automation, gated input). Off by default; persisted
   * in `settings` (`desktop_control_enabled`).
   */
  desktopControlEnabled: boolean;
  /**
   * PA-289: Boot-time Unix socket path for `pa-holder`, or `null` when unset.
   * Strictly boot-time (`POCKETAGENT_HOLDER_SOCKET`), never in `SETTINGS_FIELDS`.
   */
  holderSocket?: string | null;
  /**
   * PA-289: "Keep agents running across restarts". Default on (`true`) when a
   * holder is available; off (`false`) forces new sessions to spawn directly
   * even with a holder present. Persisted in `settings`
   * (`keep_agents_running_across_restarts`); live for new sessions only.
   */
  keepAgentsRunningAcrossRestarts: boolean;
  /**
   * PA-292: Optional boot-time override for the shipped `pa-holder` binary
   * path (`POCKETAGENT_HOLDER_SHIPPED_BIN`). Strictly boot-time only.
   */
  holderShippedBin?: string | null;
  /**
   * PA-292: "Upgrade holder automatically". Default on (`true`); compares
   * shipped `pa-holder` version vs running (`hello`) on boot and upgrades
   * in place via `execve` (or falls back to idle-restart). Persisted in
   * `settings` (`upgrade_holder_automatically`); human-only.
   */
  upgradeHolderAutomatically: boolean;
  /**
   * PA-293: Route terminal sessions through `pa-holder` PTY mode when backend
   * is `direct` (auto-enabled for Docker `runner` containers; native keeps tmux).
   */
  holderTerminals?: boolean;
}

const MIN_TOKEN_LENGTH = 24;

const TOKEN_HELP = `
PocketAgent requires an access token. It is not auto-generated, because a token
printed once into a terminal is easy to lose and easy to leak into scrollback.

Generate one and store it in .env:

    node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

then add to ${path.join(REPO_ROOT, '.env')}:

    POCKETAGENT_AUTH_TOKEN=<the generated value>

Or run:  pnpm generate-token
`.trim();

function canonicalizeRoots(raw: string, platform: NodeJS.Platform = process.platform): string[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const pathMod = pathModuleFor(platform);
  const seen = new Set<string>();
  const roots: string[] = [];
  const problems: string[] = [];

  for (const part of parts) {
    const expanded = part.startsWith('~') ? pathMod.join(os.homedir(), part.slice(1)) : part;
    const absolute = pathMod.resolve(platform === 'win32' ? expanded.replace(/\//g, '\\') : expanded);
    let real: string;
    try {
      const rawReal = platform === 'win32' ? fs.realpathSync.native(absolute) : fs.realpathSync(absolute);
      real = canonicalizePath(rawReal, { platform, realpathSync: () => rawReal });
    } catch {
      problems.push(`  ${part} -> does not exist or is not readable`);
      continue;
    }
    if (!fs.statSync(real).isDirectory()) {
      problems.push(`  ${part} -> not a directory`);
      continue;
    }
    if (real === pathMod.parse(real).root) {
      problems.push(`  ${part} -> refusing to use "/" as a workspace root`);
      continue;
    }
    const key = canonicalPathKey(real, { platform, realpathSync: () => real });
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(real);
    }
  }

  return roots;
}

/**
 * Absolute, symlink-resolved form of a path that does not necessarily exist
 * yet — the data root is created on first boot (`openDatabase` mkdirs it), so
 * it cannot be handed straight to `realpathSync` the way a workspace root can.
 * Resolves the deepest ancestor that *does* exist and re-appends the rest, so
 * a symlinked parent is still collapsed before containment is tested.
 */
function realpathUncreated(target: string, platform: NodeJS.Platform = process.platform): string {
  return canonicalizePath(target, { platform });
}

/**
 * PA-62. Unset returns today's path and skips every check below, which is what
 * makes an existing install bit-for-bit unaffected — and is load-bearing for a
 * second reason: a dev checkout is very often itself inside a workspace root,
 * so applying the containment refusal to the default would fail the boot of
 * installs that have worked for months.
 *
 * An explicitly set root is checked, because making this configurable removed a
 * structural guarantee (see `Config.databasePath`) and an env var that can be
 * pointed anywhere should at least refuse the one place it must never go: a
 * tree an agent is allowed to edit. `pocketagent.db` holds webhook signing
 * secrets and encrypted provider keys, and an agent running `git clean -xfd`,
 * or a worktree delete, would take it out — the same "app state does not live
 * inside an agent-writable tree" rule `usage/probe-cwd.ts` records after the
 * rate-limit poller filed 288 transcripts a day into a workspace.
 *
 * Known limit, deliberately not papered over: this sees only the roots *seeded*
 * from the environment. The real folder list lives in the database and is
 * managed from the UI, so a folder added later can still come to contain the
 * data root, and nothing re-checks at that point.
 */
/**
 * Where an npm-method `POST /api/agents/install` writes (PA-68, narrowed by
 * PA-104).
 *
 * Since PA-104 no catalogued agent installs here: every one uses its vendor's
 * official installer and official location (`agents/catalog.ts`), because a
 * Settings install into this prefix is exactly what made the server run a
 * different binary from a human's login shell. The prefix stays for two
 * reasons — the npm fallback for a future agent with no official installer,
 * and finding the copies pre-PA-104 installs left here, which
 * `agents/registry.ts` searches *last* (demoting it from wherever `PATH` put
 * it) and reports as leftovers the setup dialog can remove.
 *
 * Defaults to `~/.npm-global` because that is where every pre-PA-104 install
 * went, bare metal and container alike. Not validated for existence: npm
 * creates it, and most hosts will never have one again.
 */
function resolveAgentInstallPrefix(raw: string | undefined): string {
  const configured = raw?.trim();
  if (!configured) return path.join(os.homedir(), '.npm-global');
  const expanded = configured.startsWith('~')
    ? path.join(os.homedir(), configured.slice(1))
    : configured;
  return path.resolve(expanded);
}

export function expandHomeDir(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveNotesVaultsDir(raw: string | undefined): string {
  const configured = raw?.trim();
  if (!configured) return path.join(os.homedir(), 'Notes');
  return path.resolve(expandHomeDir(configured));
}

/**
 * Validates a candidate default Notes vaults folder (or auto-creatable vault
 * parent dir). Checks symlinks and existing ancestors before anything runs
 * `mkdir`, refusing relative paths, filesystem root `/`, non-directory
 * ancestors, broken symlinks, and anything overlapping `dataDir`.
 */
export function notesVaultsDirProblem(
  raw: string | null | undefined,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return 'Default vaults folder cannot be empty.';
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return 'Default vaults folder contains invalid control characters.';
  }
  const expanded = expandHomeDir(trimmed);
  if (!path.isAbsolute(expanded)) {
    return 'Default vaults folder must be an absolute path (or start with "~/").';
  }
  const absolute = path.resolve(expanded);
  let walk = absolute;
  for (;;) {
    try {
      const lst = fs.lstatSync(walk);
      if (lst.isSymbolicLink()) {
        let st: fs.Stats;
        try {
          st = fs.statSync(walk);
        } catch {
          return `Default vaults folder traverses a broken symlink: ${walk}`;
        }
        if (!st.isDirectory()) {
          return `Default vaults folder path is not a directory: ${walk}`;
        }
      } else if (!lst.isDirectory()) {
        return `Default vaults folder path is not a directory: ${walk}`;
      }
      break;
    } catch {
      const parent = path.dirname(walk);
      if (parent === walk) break;
      walk = parent;
    }
  }
  const candidateReal = realpathUncreated(absolute, platform);
  if (candidateReal === pathModuleFor(platform).parse(candidateReal).root) {
    return 'Refusing to use filesystem root "/" as the default vaults folder.';
  }
  const dataDirReal = realpathUncreated(dataDir, platform);
  if (
    isContained(dataDirReal, candidateReal, platform) ||
    isContained(candidateReal, dataDirReal, platform)
  ) {
    return 'Default vaults folder cannot be inside or contain the PocketAgent data directory.';
  }
  return null;
}

export { realpathUncreated };

/**
 * Why `tmuxSessionScopeSlice` is refused outside Linux (PA-126).
 *
 * `TmuxBackend` uses `tmuxSessionScopeSlice` by wrapping `tmux start-server` in
 * `systemd-run --user --scope --slice=<slice>`. On macOS (`darwin`) there is no
 * `systemd-run`, so accepting the setting at config load or in `PATCH /api/settings`
 * would only fail later when spawning the first tmux session.
 */
export function tmuxSessionScopeSliceProblem(
  slice: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
  /**
   * Whether `systemd-run` must also be on PATH. Linux is not enough: a container
   * has no systemd. Off for `loadConfig`, where a missing binary degrades to an
   * unscoped server with a warning (`scopedCommandOrPlain`) rather than refusing
   * the boot; on for the Settings route and `update_settings`, where saving a
   * value that cannot work is the mistake to catch.
   */
  findSystemdRunFn: (() => string | null) | null = null,
): string | null {
  const trimmed = slice?.trim() ?? '';
  if (!trimmed) return null;
  if (platform === 'linux') {
    if (findSystemdRunFn === null || findSystemdRunFn() !== null) return null;
    return (
      `tmuxSessionScopeSlice (${JSON.stringify(trimmed)}) needs \`systemd-run\`, which is not on this host's PATH ` +
      `(a container, or a Linux host without systemd). Leave it empty here.`
    );
  }
  return (
    `POCKETAGENT_TMUX_SESSION_SCOPE_SLICE (${JSON.stringify(trimmed)}) is only supported on Linux ` +
    `(current platform: ${platform}). It wraps the tmux server in \`systemd-run --user --scope\`, which requires systemd. ` +
    `Leave POCKETAGENT_TMUX_SESSION_SCOPE_SLICE unset or empty on ${platform}.`
  );
}

function resolveDataDir(
  raw: string | undefined,
  workspaceRoots: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  allowInsecureDataDirAcl = false,
  aclOpts?: WindowsDataDirAclOptions,
): string {
  const configured = raw?.trim();
  const pathMod = pathModuleFor(platform);
  let resolved: string;

  if (!configured) {
    if (platform === 'win32') {
      resolved = realpathUncreated(defaultWindowsDataDir(env), 'win32');
    } else {
      return path.join(REPO_ROOT, 'data');
    }
  } else {
    const expanded = configured.startsWith('~')
      ? pathMod.join(os.homedir(), configured.slice(1))
      : configured;
    resolved = realpathUncreated(expanded, platform);

    if (resolved === pathMod.parse(resolved).root) {
      throw new ConfigError('POCKETAGENT_DATA_DIR refuses to use "/" as the data root.');
    }

    for (const root of workspaceRoots) {
      // On `darwin` (APFS) and `win32` (NTFS), `isContained` compares
      // case-insensitively (unified via `path-identity.ts`) so differently-cased
      // uncreated tails cannot bypass the workspace-root containment refusal.
      if (isContained(root, resolved, platform)) {
        throw new ConfigError(
          `POCKETAGENT_DATA_DIR (${resolved}) is inside the workspace root ${root}.\n\n` +
            `The data root holds pocketagent.db — webhook signing secrets and ` +
            `encrypted provider API keys — plus the Pocket Agent scratch and skills ` +
            `directories. An agent working in that tree can rewrite or delete all of ` +
            `it. Point POCKETAGENT_DATA_DIR outside every workspace root.`,
        );
      }
    }
  }

  // PA-271: On Windows, POSIX 0600/0700 modes are ignored and new files inherit
  // the parent directory's ACL. If the data root already exists, verify its ACL
  // right here (mirroring the workspace-root refusal above); if it does not
  // exist yet, first-boot `ensureDataDirReady` creates, hardens, and verifies it.
  if (platform === 'win32') {
    const existsFn = aclOpts?.existsSync ?? fs.existsSync;
    if (existsFn(resolved)) {
      try {
        assertWindowsDataDirAclSecure(resolved, {
          ...aclOpts,
          platform,
          env,
          allowInsecure: allowInsecureDataDirAcl,
        });
      } catch (err) {
        if (err instanceof WindowsDataDirAclError) {
          throw new ConfigError(err.message);
        }
        throw err;
      }
    }
  }

  // Note the reverse direction is allowed on purpose: a workspace root *inside*
  // the data root is a plausible container layout (one volume at /data holding
  // both repos and state), and the hazard above does not run that way.
  return resolved;
}

/**
 * PA-271: Ensures `config.dataDir` is created and protected by a private ACL on
 * Windows (first-boot creation + `icacls` hardening + ACL verification). Throws
 * `ConfigError` on failure so `server.ts` exits with EX_CONFIG (78).
 *
 * Complete no-op on POSIX (`linux`, `darwin`).
 */
export function ensureDataDirReady(
  config: Pick<Config, 'dataDir' | 'allowInsecureDataDirAcl'>,
  opts: WindowsDataDirAclOptions = {},
): void {
  try {
    prepareWindowsDataDir(config.dataDir, {
      ...opts,
      allowInsecure: opts.allowInsecure ?? config.allowInsecureDataDirAcl ?? false,
    });
  } catch (err) {
    if (err instanceof WindowsDataDirAclError) {
      throw new ConfigError(err.message);
    }
    throw err;
  }
}

/**
 * PA-289: Validate and normalize `POCKETAGENT_HOLDER_SOCKET`.
 *
 * Strictly Unix domain socket paths only — never TCP, HTTP, or relative paths.
 * Returns `null` when unset or blank (direct-spawn mode).
 */
export function parseHolderSocketPath(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (trimmed.toLowerCase().startsWith('unix://')) {
      const stripped = trimmed.slice('unix://'.length);
      if (!path.posix.isAbsolute(stripped)) {
        throw new ConfigError(
          `POCKETAGENT_HOLDER_SOCKET must be an absolute Unix socket path, got ${JSON.stringify(raw)}.`,
        );
      }
      return stripped;
    }
    throw new ConfigError(
      `POCKETAGENT_HOLDER_SOCKET must be a Unix domain socket path (TCP/HTTP URLs are never allowed), got ${JSON.stringify(raw)}.`,
    );
  }
  const expanded = trimmed.startsWith('~') ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  if (!path.posix.isAbsolute(expanded)) {
    throw new ConfigError(
      `POCKETAGENT_HOLDER_SOCKET must be an absolute Unix socket path, got ${JSON.stringify(raw)}.`,
    );
  }
  return expanded;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  shellLookupOpts?: ExecutableLookupOptions,
  aclOpts?: WindowsDataDirAclOptions,
): Config {
  const parsed = RawEnv.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${details}`);
  }
  const e = parsed.data;

  const token = e.POCKETAGENT_AUTH_TOKEN?.trim();
  if (!token) throw new ConfigError(`POCKETAGENT_AUTH_TOKEN is not set.\n\n${TOKEN_HELP}`);
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `POCKETAGENT_AUTH_TOKEN is only ${token.length} characters. ` +
        `PocketAgent grants terminal access to this machine, so a minimum of ` +
        `${MIN_TOKEN_LENGTH} characters is enforced.\n\n${TOKEN_HELP}`,
    );
  }

  // Optional now: workspaces live in the database and are managed from the UI,
  // and this only seeds them on first run. Unset is safe — it means no folders
  // at all, and the app asks you to add one — which is why the old hard failure
  // is gone. It never meant "the whole filesystem" and still does not.
  const rootsRaw = e.POCKETAGENT_WORKSPACE_ROOTS?.trim() ?? '';

  const host = e.HOST.trim();
  const isNetworkExposed = !['127.0.0.1', 'localhost', '::1'].includes(host);

  const allowedOrigins =
    e.POCKETAGENT_ALLOWED_ORIGINS?.trim()
      ?.split(',')
      .map((o) => o.trim().replace(/\/$/, ''))
      .filter(Boolean) ?? null;

  let trustedFeedOrigins: string[] = [];
  try {
    trustedFeedOrigins = parseTrustedFeedOrigins(e.POCKETAGENT_TRUSTED_FEED_ORIGINS);
  } catch (err) {
    throw new ConfigError(
      `POCKETAGENT_TRUSTED_FEED_ORIGINS: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const isProduction = e.NODE_ENV === 'production';

  // Hoisted out of the returned object literal because `resolveDataDir` has to
  // test the data root against these.
  const workspaceRoots = canonicalizeRoots(rootsRaw, platform);

  const effectiveAclOpts: WindowsDataDirAclOptions | undefined =
    aclOpts || shellLookupOpts
      ? { lookupOpts: shellLookupOpts, ...aclOpts }
      : undefined;

  const dataDir = resolveDataDir(
    e.POCKETAGENT_DATA_DIR,
    workspaceRoots,
    platform,
    env,
    e.POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL,
    effectiveAclOpts,
  );
  const databasePath = pathModuleFor(platform).join(dataDir, 'pocketagent.db');

  const webDistPath = e.POCKETAGENT_WEB_DIST
    ? path.resolve(e.POCKETAGENT_WEB_DIST)
    : path.join(REPO_ROOT, 'apps/web/dist');

  // Unset is fine (the feature turns itself off); a bad value is not, and is
  // re-thrown as a `ConfigError` so it reads like every other boot-time
  // configuration complaint rather than an unhandled crypto error.
  let settingsEncKey: Buffer | undefined;
  try {
    settingsEncKey = parseSettingsEncKey(e.POCKETAGENT_SETTINGS_ENC_KEY);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  // Same "unset disables, invalid throws" shape as settingsEncKey above, but
  // for a URL rather than a crypto key: unset just means PA-20's voice
  // feature is off, while a typo'd value fails at boot instead of on the
  // first tap of the mic button.
  let liveSttUrl: string | null = null;
  const liveSttUrlRaw = e.POCKETAGENT_LIVE_STT_URL?.trim();
  if (liveSttUrlRaw) {
    try {
      liveSttUrl = new URL(liveSttUrlRaw).toString().replace(/\/$/, '');
    } catch {
      throw new ConfigError(`POCKETAGENT_LIVE_STT_URL is not a valid URL: ${JSON.stringify(liveSttUrlRaw)}`);
    }
  }

  const backendProblem = processBackendProblem(e.POCKETAGENT_BACKEND, {
    platform,
    tmuxBin: e.POCKETAGENT_TMUX_BIN.trim(),
    checkBinary: false,
  });
  if (backendProblem !== null) {
    throw new ConfigError(backendProblem);
  }

  const adoptTmuxSocket = e.POCKETAGENT_ADOPT_TMUX_SOCKET.trim();
  const adoptProblem = adoptTmuxSocketProblem(adoptTmuxSocket, {
    platform,
    tmuxBin: e.POCKETAGENT_TMUX_BIN.trim(),
    checkBinary: false,
  });
  if (adoptProblem !== null) {
    throw new ConfigError(adoptProblem);
  }

  const tmuxSessionScopeSlice = e.POCKETAGENT_TMUX_SESSION_SCOPE_SLICE.trim() || null;
  const sliceProblem = tmuxSessionScopeSliceProblem(tmuxSessionScopeSlice, platform);
  if (sliceProblem !== null) {
    throw new ConfigError(sliceProblem);
  }

  const notesVaultsDirRaw = e.POCKETAGENT_NOTES_VAULTS_DIR?.trim();
  if (notesVaultsDirRaw) {
    const notesDirProblem = notesVaultsDirProblem(notesVaultsDirRaw, dataDir, platform);
    if (notesDirProblem !== null) {
      throw new ConfigError(`POCKETAGENT_NOTES_VAULTS_DIR: ${notesDirProblem}`);
    }
  }
  const notesVaultsDir = resolveNotesVaultsDir(notesVaultsDirRaw);

  let extensionId: string | null = null;
  const extensionIdRaw = e.POCKETAGENT_EXTENSION_ID?.trim();
  if (extensionIdRaw) {
    if (!isValidChromeExtensionId(extensionIdRaw)) {
      throw new ConfigError(
        `POCKETAGENT_EXTENSION_ID must be a 32-character lowercase [a-p] Chrome extension ID, got ${JSON.stringify(extensionIdRaw)}.`,
      );
    }
    extensionId = extensionIdRaw;
  }

  let codeServerTarget: CodeServerTarget | null = null;
  try {
    codeServerTarget = parseCodeServerTarget(e.POCKETAGENT_CODE_SERVER_SOCKET);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  const holderSocket = parseHolderSocketPath(e.POCKETAGENT_HOLDER_SOCKET);

  let apns: ApnsConfig | null = null;
  try {
    apns = parseApnsEnvConfig(env, 'POCKETAGENT_APNS_');
  } catch (err) {
    throw new ConfigError(err instanceof ApnsConfigError ? err.message : String(err));
  }

  let androidPush: AndroidPushConfig | null = null;
  try {
    androidPush = parseAndroidPushEnvConfig(env, 'POCKETAGENT_');
  } catch (err) {
    throw new ConfigError(err instanceof AndroidPushConfigError ? err.message : String(err));
  }

  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    host,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    authToken: token,
    workspaceRoots,
    allowedOrigins,
    trustedFeedOrigins,
    dataDir,
    allowInsecureDataDirAcl: e.POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL,
    databasePath,
    maxSessions: e.MAX_SESSIONS,
    browserIdleMinutes: e.POCKETAGENT_BROWSER_IDLE_MINUTES,
    outputBufferBytes: e.OUTPUT_BUFFER_BYTES,
    sessionIdleTimeoutSeconds: e.SESSION_IDLE_TIMEOUT,
    sessionTtlMs: e.POCKETAGENT_SESSION_TTL_HOURS * 3600 * 1000,
    sessionMaxLifetimeMs: e.POCKETAGENT_SESSION_MAX_LIFETIME_HOURS * 3600 * 1000,
    cookieSecure:
      e.POCKETAGENT_COOKIE_SECURE === undefined || e.POCKETAGENT_COOKIE_SECURE.trim() === ''
        ? isProduction
        : ['1', 'true', 'yes', 'on'].includes(e.POCKETAGENT_COOKIE_SECURE.trim().toLowerCase()),
    trustProxy: e.POCKETAGENT_TRUST_PROXY,
    globalSkipPermissionsDefault: e.POCKETAGENT_GLOBAL_SKIP_PERMISSIONS,
    shell: resolveDefaultShell(env, platform, shellLookupOpts),
    claudeBin: e.POCKETAGENT_CLAUDE_BIN.trim(),
    agyBin: e.POCKETAGENT_AGY_BIN.trim(),
    opencodeBin: e.POCKETAGENT_OPENCODE_BIN.trim(),
    codexBin: e.POCKETAGENT_CODEX_BIN.trim(),
    piBin: e.POCKETAGENT_PI_BIN.trim(),
    agentInstallPrefix: resolveAgentInstallPrefix(e.POCKETAGENT_AGENT_INSTALL_PREFIX),
    notesVaultsDir,
    settingsEncKey,
    webDistPath,
    backend: e.POCKETAGENT_BACKEND,
    tmuxBin: e.POCKETAGENT_TMUX_BIN.trim(),
    tmuxSocket: e.POCKETAGENT_TMUX_SOCKET.trim(),
    adoptTmuxSocket,
    tmuxSessionScopeSlice,
    pushContact: e.POCKETAGENT_PUSH_CONTACT.trim(),
    apns,
    androidPush,
    isNetworkExposed,
    mdnsAdvertise: e.POCKETAGENT_MDNS_ADVERTISE,
    codeServerBaseUrl: e.POCKETAGENT_CODE_SERVER_URL?.trim() || null,
    codeServerTarget,
    liveSttUrl,
    liveSttModel: e.POCKETAGENT_LIVE_STT_MODEL?.trim() || null,
    liveSttTtsModel: e.POCKETAGENT_LIVE_STT_TTS_MODEL?.trim() || null,
    // PA-83 #1: literal defaults, not env-derived — see the `Config` field's
    // own doc comment above for why these two have no `RawEnv` counterpart.
    voiceTurnSensitivity: 5,
    voiceTurnSilenceMs: 800,
    voiceSpokenSummaryEnabled: true,
    attachmentRetentionDays: 0,
    hostDescription: '',
    hostTags: [],
    extensionId,
    durableTurnsHumanEnabled: true,
    durableTurnsUnattendedEnabled: true,
    desktopHelperBin: e.POCKETAGENT_DESKTOP_HELPER_BIN?.trim() || null,
    desktopControlEnabled: false,
    holderSocket,
    keepAgentsRunningAcrossRestarts: true,
    holderShippedBin: e.POCKETAGENT_HOLDER_SHIPPED_BIN?.trim() || null,
    upgradeHolderAutomatically: true,
    holderTerminals: e.POCKETAGENT_HOLDER_TERMINALS === 'true',
  };
}
