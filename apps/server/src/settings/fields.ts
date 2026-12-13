import { HOST_CAPABILITY_TAG_PATTERN } from '@pocketagent/protocol';
import type { Config } from '../config/index.js';

/**
 * Maps one `Config` field onto a row in the `settings` table.
 *
 * This is the generalization of the seed-once pattern `workspaces_seeded` and
 * `global_skip_permissions` already used (see `db/index.ts`): configuration
 * only ever *seeds* a field's first value from the environment; after that,
 * the database wins forever, on every future boot, regardless of what `.env`
 * says. See CLAUDE.md and the settings-page plan for why: an inherited or
 * edited env var silently outranking a persisted choice on every restart is
 * exactly the bug this exists to close off.
 *
 * `live: true` means the running server re-reads `config.<key>` at the
 * moment it's used (already true for several fields — `SessionManager` reads
 * `this.opts.maxSessions` etc. live, several routes read `config.X` per
 * request), so a `PATCH /api/settings` that mutates the shared `config`
 * object takes effect immediately. `live: false` means some other module
 * captured the value into its own constructor closure at boot (the agent
 * registry, the process backend, Fastify's own `trustProxy` option, ...); the
 * write still persists, it just needs a restart to be picked up.
 */
export interface SettingsField<K extends keyof Config = keyof Config> {
  key: K;
  /** Row key in the `settings` table. snake_case, matching existing rows. */
  dbKey: string;
  live: boolean;
  parse(raw: string): Config[K];
  serialize(value: Config[K]): string;
}

const str = <K extends keyof Config>(key: K, dbKey: string, live: boolean): SettingsField<K> => ({
  key,
  dbKey,
  live,
  parse: (raw) => raw as Config[K],
  serialize: (value) => value as unknown as string,
});

const num = <K extends keyof Config>(key: K, dbKey: string, live: boolean): SettingsField<K> => ({
  key,
  dbKey,
  live,
  parse: (raw) => Number(raw) as Config[K],
  serialize: (value) => String(value),
});

const bool = <K extends keyof Config>(key: K, dbKey: string, live: boolean): SettingsField<K> => ({
  key,
  dbKey,
  live,
  parse: (raw) => (raw === '1') as Config[K],
  serialize: (value) => (value ? '1' : '0'),
});

/** `null` <-> `''` on the wire; a present-but-empty row still round-trips to `null`. */
const nullableStr = <K extends keyof Config>(
  key: K,
  dbKey: string,
  live: boolean,
): SettingsField<K> => ({
  key,
  dbKey,
  live,
  parse: (raw) => (raw.trim() === '' ? null : raw) as Config[K],
  serialize: (value) => (value === null ? '' : (value as unknown as string)),
});

/**
 * Every field in `RawEnv` (`config/index.ts`) except the ones that structurally
 * cannot move here: `HOST`/`PORT` (needed to bind before a settings page is
 * even reachable), `DATABASE_PATH` (needed to open the very database that
 * would store it), `NODE_ENV` (a deployment mode, not an app setting), and
 * `POCKETAGENT_AUTH_TOKEN` (left out of this change entirely — see the plan).
 */
export const SETTINGS_FIELDS: readonly SettingsField[] = [
  str('logLevel', 'log_level', true),
  {
    key: 'allowedOrigins',
    dbKey: 'allowed_origins',
    live: true,
    parse: (raw) => {
      if (raw.trim() === '') return null;
      const list = raw
        .split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter(Boolean);
      return list.length > 0 ? list : null;
    },
    serialize: (value) => (value === null ? '' : value.join(',')),
  } as SettingsField<'allowedOrigins'>,
  num('maxSessions', 'max_sessions', true),
  num('outputBufferBytes', 'output_buffer_bytes', true),
  num('sessionIdleTimeoutSeconds', 'session_idle_timeout_seconds', true),
  num('sessionTtlMs', 'session_ttl_ms', true),
  num('sessionMaxLifetimeMs', 'session_max_lifetime_ms', true),
  bool('cookieSecure', 'cookie_secure', true),
  bool('trustProxy', 'trust_proxy', false),
  nullableStr('codeServerBaseUrl', 'code_server_url', true),
  // PA-20: live, not restart-required — `VoiceTtsService`/`routes/voice.ts`
  // both read `config.liveSttUrl` through a getter closure rather than
  // capturing a constructed `LiveSttClient` at boot, specifically so this
  // can be `true` here (see those two files' own doc comments). Getting
  // this flag wrong the other way (marking it live without that refactor)
  // is exactly the bug this field's own doc comment above warns about.
  nullableStr('liveSttUrl', 'live_stt_url', true),
  // PA-81: live STT and TTS model overrides, take effect immediately
  nullableStr('liveSttModel', 'live_stt_model', true),
  nullableStr('liveSttTtsModel', 'live_stt_tts_model', true),
  // PA-83 #1: live-listen VAD tuning. `live` because nothing on the server
  // caches these — the browser re-reads them from `GET /api/settings` each
  // time it constructs a `LiveListenController`, the same "no restart"
  // shape `liveSttUrl` above already established for a voice-feature knob.
  num('voiceTurnSensitivity', 'voice_turn_sensitivity', true),
  num('voiceTurnSilenceMs', 'voice_turn_silence_ms', true),
  // PA-84: read live in `ws/index.ts`'s `case 'prompt'`, so a toggle applies
  // to the very next turn of an already-running session.
  bool('voiceSpokenSummaryEnabled', 'voice_spoken_summary_enabled', true),
  str('shell', 'shell', false),
  str('claudeBin', 'claude_bin', false),
  str('agyBin', 'agy_bin', false),
  str('opencodeBin', 'opencode_bin', false),
  str('codexBin', 'codex_bin', false),
  str('piBin', 'pi_bin', false),
  // PA-68. `live` because nothing caches it: `AgentInstallService` and
  // `resolveExecutable` (PA-104, which demotes it to last) both read
  // `config.agentInstallPrefix` per call, so a change applies with no restart.
  str('agentInstallPrefix', 'agent_install_prefix', true),
  str('webDistPath', 'web_dist_path', false),
  str('backend', 'backend', false),
  str('tmuxBin', 'tmux_bin', false),
  str('tmuxSocket', 'tmux_socket', false),
  str('adoptTmuxSocket', 'adopt_tmux_socket', false),
  nullableStr('tmuxSessionScopeSlice', 'tmux_session_scope_slice', false),
  str('pushContact', 'push_contact', false),
  // PA-137: read by every retention sweep, so a change needs no restart.
  num('attachmentRetentionDays', 'attachment_retention_days', true),
  // Live: NotesVaultService reads `config.notesVaultsDir` through a getter
  // closure when creating or cloning a vault, so a change needs no restart.
  str('notesVaultsDir', 'notes_vaults_dir', true),
  // PA-133: operator-declared host capability card fields, read per-request by
  // `GET /api/capabilities` and `get_capabilities`.
  str('hostDescription', 'host_description', true),
  {
    key: 'hostTags',
    dbKey: 'host_tags',
    live: true,
    parse: (raw) => {
      const trimmed = raw.trim();
      if (trimmed === '') return [];
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return Array.from(
            new Set(
              parsed
                .filter((item): item is string => typeof item === 'string')
                .map((item) => item.trim())
                .filter((item) => HOST_CAPABILITY_TAG_PATTERN.test(item)),
            ),
          );
        }
      } catch {
        // Fallback for comma-separated storage if ever written by hand.
      }
      return Array.from(
        new Set(
          trimmed
            .split(',')
            .map((item) => item.trim())
            .filter((item) => HOST_CAPABILITY_TAG_PATTERN.test(item)),
        ),
      );
    },
    serialize: (value) => JSON.stringify(value),
  } as SettingsField<'hostTags'>,
  // PA-199: durable turns auto-resume switches (live — read at shutdown and boot).
  bool('durableTurnsHumanEnabled', 'durable_turns_human_enabled', true),
  bool('durableTurnsUnattendedEnabled', 'durable_turns_unattended_enabled', true),
  // PA-278: host-level opt-in for native desktop control (off by default, live).
  bool('desktopControlEnabled', 'desktop_control_enabled', true),
  // PA-289: keep supported coding agents running in `pa-holder` across PA restarts
  // (default on when a holder is available; applies to new sessions only, live).
  bool('keepAgentsRunningAcrossRestarts', 'keep_agents_running_across_restarts', true),
  // PA-292: automatically upgrade `pa-holder` on boot when shipped version is newer
  // (default on; human-only, live).
  bool('upgradeHolderAutomatically', 'upgrade_holder_automatically', true),
] as unknown as readonly SettingsField[];

export const RESTART_REQUIRED_KEYS: readonly string[] = SETTINGS_FIELDS.filter((f) => !f.live).map(
  (f) => f.key,
);
