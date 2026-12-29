import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionStatus } from '@pocketagent/protocol';
import {
  CLIENT_ERRORS_DDL,
  NATIVE_LIVE_ACTIVITY_TOKENS_DDL,
  NATIVE_PUSH_DEVICES_DDL,
  NATIVE_PUSH_META_DDL,
} from '@pocketagent/node-kit';
import { canonicalizePath, canonicalPathKey } from '../path-identity.js';
import { normalizeCapabilities } from '../planner/model-capabilities.js';

export type Db = Database.Database;

export interface SessionRow {
  id: string;
  title: string;
  agent: string;
  command: string;
  args_json: string;
  cwd: string;
  env_keys_json: string;
  status: SessionStatus;
  pid: number | null;
  cols: number;
  rows: number;
  exit_code: number | null;
  exit_signal: number | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  last_activity_at: number | null;
  /** Which process backend owns it: 'direct' or 'tmux'. */
  backend: string;
  /** Backend-specific handle that survives a restart (a tmux session name). */
  external_id: string | null;
  /** 'terminal' | 'structured'. */
  transport: string;
  /** The agent's own conversation id, for resuming a structured session. */
  agent_session_id: string | null;
  /** 1 when this session was started with approvals bypassed. */
  skip_permissions: number;
  /**
   * Stable id of the tmux pane this session adopted (`AdoptableTarget.id`),
   * or null for a session that started its own process. Persisted — not just
   * used transiently to resolve the attach request — so a session row keeps
   * a durable link back to the pane it came from even after the process
   * behind it (the tmux *client*, not the pane) has exited. That link is
   * what lets the home screen collapse repeated detach/reattach cycles on
   * the same pane into one chat instead of a new row every time.
   */
  adopt_target_id: string | null;
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human-started / trigger-started sessions.
   */
  planner_chat_id: string | null;
  /** PA-199: last known wire/alias model for restoring on boot re-activation. */
  model?: string | null;
  /** PA-199: effort level (paired with `effort_set` for the tri-state omitted vs null). */
  effort?: string | null;
  effort_set?: number;
  /** PA-199: active operating mode (`agy acp`: `default`, `plan`, `accept-edits`, `auto`). */
  mode?: string | null;
  /**
   * PA-199: 1 ONLY when `spec.skipPermissions === true` was explicitly active
   * on the session — never conflated with `AgySession.bypassedBySettings` or
   * `everAutoApprovedByMode` (which flip sticky `skip_permissions` for disclosure
   * without escalating `agy`'s CLI flags).
   */
  explicit_skip_permissions?: number;
  /** PA-199 / PA-169: 1 when this session was started with Hub Fleet MCP attached. */
  attach_fleet_mcp?: number;
  /**
   * PA-289: `pa-holder` process id when this session runs in held mode
   * (survives PocketAgent restarts), or `null` for direct mode. Single source
   * of truth read by boot reconcile, drain blockers, PA-199, and UI.
   */
  holder_process_id?: string | null;
  /** PA-290: last holder output sequence number processed through `EventBuffer`. */
  holder_last_seq?: number;
  /** PA-290: saved Claude SDK `initialize` `control_response` payload (without `request_id`). */
  holder_init_reply_json?: string | null;
  /** PA-290: unanswered CLI `control_request`s (`[{ requestId, seq, line }]`) to re-inject on reattach. */
  holder_pending_control_requests_json?: string | null;
  /** PA-290: bounded ring of recently processed SDK message UUIDs for cross-restart replay dedupe. */
  holder_seen_uuids_json?: string | null;
  /** PA-290: recorded reason this session runs in direct mode (`null` when held). */
  holder_direct_reason?: string | null;
  /** PA-290: JSON array of `additionalDirectories` passed at spawn so reattach restores `SessionInfo`. */
  additional_directories_json?: string | null;
  /** PA-301: epoch ms of the most recent human/MCP prompt sent to this session (for CI push-routing Guardrail #4). */
  last_human_prompt_at?: number | null;
}

export type SessionMcpTokenKind = 'notes' | 'browser' | 'desktop';

/**
 * PA-290: Session-scoped HTTP MCP token verification records (one-way
 * `sha256(token)` digest only — never plaintext, same security posture as
 * `hub_credentials` and `mcp_client_tokens`). Persisted for held sessions so
 * Notes, Browser, and Desktop MCP servers keep authenticating the live Claude
 * process across PocketAgent restarts without requiring `POCKETAGENT_SETTINGS_ENC_KEY`.
 */
export interface SessionMcpTokenRow {
  session_id: string;
  kind: SessionMcpTokenKind;
  principal_id: string;
  token_sha256: string;
  meta_json: string;
  created_at: number;
}

export const SESSION_MCP_TOKENS_DDL = `
  CREATE TABLE IF NOT EXISTS session_mcp_tokens (
    session_id   TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('notes', 'browser', 'desktop')),
    principal_id TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    meta_json    TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (session_id, kind)
  );
  CREATE INDEX IF NOT EXISTS idx_session_mcp_tokens_session ON session_mcp_tokens (session_id);
`;

/**
 * PA-291: Shared-daemon holder state (`opencode serve`, `codex app-server`).
 * Tracks the single held daemon process per shared engine so PocketAgent can
 * reattach to its live HTTP port / JSON-RPC stream on boot without spawning a
 * duplicate server.
 */
export type HolderSharedServerEngine = 'opencode' | 'codex';

export interface HolderSharedServerRow {
  engine: HolderSharedServerEngine;
  holder_process_id: string;
  pid: number | null;
  last_seq: number;
  state_json: string;
  updated_at: number;
}

export const HOLDER_SHARED_SERVERS_DDL = `
  CREATE TABLE IF NOT EXISTS holder_shared_servers (
    engine            TEXT PRIMARY KEY CHECK (engine IN ('opencode', 'codex')),
    holder_process_id TEXT NOT NULL,
    pid               INTEGER,
    last_seq          INTEGER NOT NULL DEFAULT 0,
    state_json        TEXT NOT NULL,
    updated_at        INTEGER NOT NULL
  );
`;

const PA290_SESSION_COLUMNS: readonly { column: string; ddl: string }[] = [
  {
    column: 'holder_last_seq',
    ddl: 'ALTER TABLE sessions ADD COLUMN holder_last_seq INTEGER NOT NULL DEFAULT 0',
  },
  {
    column: 'holder_init_reply_json',
    ddl: 'ALTER TABLE sessions ADD COLUMN holder_init_reply_json TEXT',
  },
  {
    column: 'holder_pending_control_requests_json',
    ddl: 'ALTER TABLE sessions ADD COLUMN holder_pending_control_requests_json TEXT',
  },
  {
    column: 'holder_seen_uuids_json',
    ddl: 'ALTER TABLE sessions ADD COLUMN holder_seen_uuids_json TEXT',
  },
  {
    column: 'holder_direct_reason',
    ddl: 'ALTER TABLE sessions ADD COLUMN holder_direct_reason TEXT',
  },
  {
    column: 'additional_directories_json',
    ddl: 'ALTER TABLE sessions ADD COLUMN additional_directories_json TEXT',
  },
];

export interface AuthSessionRow {
  id: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  user_agent: string | null;
}

/**
 * PA-225: WebAuthn passkeys registered for browser login.
 *
 * Stores public keys and metadata only (nothing secret, so no `secret-box` is
 * needed). Every lookup reads fresh from SQLite with no in-memory cache so
 * deleting a passkey takes effect on its very next login.
 */
export interface AuthPasskeyRow {
  id: string;
  credential_id: string;
  rp_id: string;
  public_key: Buffer;
  counter: number;
  transports_json: string;
  device_type: string;
  backed_up: number;
  label: string;
  created_at: number;
  last_used_at: number | null;
}

/**
 * The `hub_credentials` table (PA-63).
 *
 * Note what is absent: any form of the token that could be presented back to
 * this server. `token_sha256` is a one-way digest, and `token_prefix` is the
 * leading characters kept deliberately in the clear so a list UI can identify
 * a row. The backend only ever *verifies* a hub credential, never replays one,
 * so there is nothing here for an encryption key to protect — unlike a custom
 * Claude provider's API key or a Telegram bot token, both of which this process
 * has to hand to somebody else in plaintext and therefore stores with
 * `crypto/secret-box.ts`. A copied `pocketagent.db` yields no usable
 * credential, which is the property PA-63 exists to create.
 *
 * There is no `expires_at`, unlike `auth_sessions`: a hub credential is
 * long-lived by design and revocation is its entire lifecycle, so a sweep that
 * silently deleted one would take a Hub offline with no operator action.
 */
export interface HubCredentialRow {
  id: string;
  label: string;
  token_sha256: string;
  token_prefix: string;
  created_at: number;
  last_seen_at: number | null;
  last_seen_ip: string | null;
}

/**
 * The `custom_claude_providers` table (PA-28).
 *
 * A named constant rather than an inline migration string because it is used
 * twice: once as a migration, and once as an idempotent repair in
 * `openDatabase` for the positional-migration hazard the two `PRAGMA
 * table_info` probes there already document. Referencing one definition is
 * what keeps the repair from drifting from the migration it repairs.
 */
export const CUSTOM_CLAUDE_PROVIDERS_DDL = `
  CREATE TABLE IF NOT EXISTS custom_claude_providers (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    provider_kind      TEXT NOT NULL,
    base_url           TEXT NOT NULL,
    api_key_ciphertext TEXT NOT NULL,
    models_json        TEXT NOT NULL,
    default_model      TEXT NOT NULL,
    small_model        TEXT,
    allow_unattended   INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  );
`;

/**
 * The `mcp_registries` table (PA-37).
 *
 * A named constant for the same reason `CUSTOM_CLAUDE_PROVIDERS_DDL` is one:
 * used both as this migration and as an idempotent repair in `openDatabase`,
 * so a database whose `schema_version` checkpoint lands at or past this
 * migration's index on some other branch's history (the positional-migration
 * hazard documented at the other repairs below) still ends up with this
 * table rather than throwing "no such table" on the first registry query.
 *
 * No new disabled-tool tables ride along with this one — an MCP tool is
 * addressed by `mcpQualifiedToolName(registryId, toolName)` and that string
 * is stored directly in the *existing* `planner_global_disabled_tools`/
 * `planner_agent_disabled_tools`/`planner_tool_approvals` tables. See PA-37's
 * posted plan for why that is the literal reading of "MCP tools treat same
 * as tools," not a parallel system that merely looks similar.
 */
export const MCP_REGISTRIES_DDL = `
  CREATE TABLE IF NOT EXISTS mcp_registries (
    id                       TEXT PRIMARY KEY,
    name                     TEXT NOT NULL,
    transport                TEXT NOT NULL,
    url                      TEXT NOT NULL,
    auth_kind                TEXT NOT NULL DEFAULT 'none',
    bearer_token_ciphertext  TEXT,
    header_name              TEXT,
    header_value_ciphertext  TEXT,
    enabled                  INTEGER NOT NULL DEFAULT 1,
    tool_count               INTEGER NOT NULL DEFAULT 0,
    last_connected_at        INTEGER,
    last_error               TEXT,
    created_at               INTEGER NOT NULL,
    updated_at               INTEGER NOT NULL
  );
`;

/**
 * The `telegram_bots`/`telegram_links` tables (PA-53).
 *
 * Same "named constant, used both as an appended migration and as an
 * idempotent repair in `openDatabase`" discipline as `CUSTOM_CLAUDE_PROVIDERS_DDL`
 * and `MCP_REGISTRIES_DDL` — a database whose `schema_version` checkpoint
 * lands at or past this migration's tail index (another branch's own tail
 * append landing on the same count) would otherwise never create these
 * tables, and every Telegram query would throw "no such table".
 *
 * `telegram_bots` is modeled directly on `custom_claude_providers`: a bot's
 * token is encrypted at rest with the same `crypto/secret-box.ts` primitive,
 * and there is deliberately no reveal endpoint (see `TelegramBotStore`) —
 * editing a bot leaves the token blank to keep the one already stored.
 * `polling_offset` is the last Telegram `update_id` consumed, persisted so a
 * restart does not re-deliver already-handled messages by starting the
 * long-poll loop from the beginning again.
 *
 * `telegram_links` is modeled on `webhook_issue_sessions`: a *cache* of which
 * Pocket Agent chat a paired Telegram id is talking to, not history — hence
 * `ON DELETE CASCADE` from the owning bot, since a pairing row outliving its
 * bot is meaningless (the same reasoning `webhook_issue_sessions`'s own doc
 * comment gives for its CASCADE). `workspace_id` is `ON DELETE SET NULL`
 * rather than CASCADE, because deleting the *Pocket Agent* a Telegram id was
 * paired to should surface as an orphaned pairing an operator can see and
 * repoint, not silently delete the pairing itself — the same distinction
 * `planner_chats.workspace_id` already draws against `planner_workspaces`.
 * `planner_chat_id` is deliberately not a foreign key either, for the same
 * reason `webhook_issue_sessions.planner_chat_id` isn't: a stale reference is
 * detected and rebuilt at read time, never a corruption to repair.
 */
/**
 * PA-118: MCP client tokens, and what each MCP client started.
 *
 * `mcp_client_tokens` is `hub_credentials`' shape plus `scopes_json`: a
 * one-way `sha256(token)` digest (the backend only ever *verifies* one, so a
 * copied database yields nothing presentable), a prefix kept in the clear for
 * the list UI, no `expires_at` (revocation — a row delete — is the whole
 * lifecycle). A separate table rather than a `kind` column on
 * `hub_credentials`, because the two principals must stay distinguishable in
 * every audit line and only this one carries scopes.
 *
 * `mcp_owned_work` records provenance and ownership: which session or Pocket
 * Agent chat an MCP client started. Its own table rather than columns on
 * `sessions`/`planner_chats` so the session manager's persistence path is
 * untouched. `client_id` is deliberately **not** a foreign key — revoking a
 * token must not erase the record of what it started, the same reason
 * `cron_runs.job_id` is `SET NULL` — and `client_label` is copied onto the row
 * so an orphan still describes itself. `target_id` is not a foreign key either:
 * `pruneOldSessions` and `SessionManager.forget` delete session rows out from
 * under it, and a CASCADE there would be harmless but a RESTRICT would make
 * pruning fail.
 *
 * A named constant because it is run twice — as a migration, and as the
 * idempotent positional-migration repair in `openDatabase`.
 */
export const MCP_SERVER_DDL = `
  CREATE TABLE IF NOT EXISTS mcp_client_tokens (
    id           TEXT PRIMARY KEY,
    label        TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    scopes_json  TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_seen_ip TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_client_tokens_created_at ON mcp_client_tokens (created_at);

  CREATE TABLE IF NOT EXISTS mcp_owned_work (
    kind         TEXT NOT NULL CHECK (kind IN ('session', 'planner_chat')),
    target_id    TEXT NOT NULL,
    client_id    TEXT NOT NULL,
    client_label TEXT NOT NULL,
    depth        INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (kind, target_id)
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_owned_work_client ON mcp_owned_work (client_id);
`;

export const TELEGRAM_DDL = `
  CREATE TABLE IF NOT EXISTS telegram_bots (
    id                   TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    bot_token_ciphertext TEXT NOT NULL,
    bot_username         TEXT,
    enabled              INTEGER NOT NULL DEFAULT 1,
    polling_offset       INTEGER,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS telegram_links (
    bot_id              TEXT NOT NULL REFERENCES telegram_bots (id) ON DELETE CASCADE,
    telegram_chat_id    TEXT NOT NULL,
    telegram_user_label TEXT,
    workspace_id        TEXT REFERENCES planner_workspaces (id) ON DELETE SET NULL,
    planner_chat_id     TEXT,
    skip_tool_approvals INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    PRIMARY KEY (bot_id, telegram_chat_id)
  );

  CREATE INDEX IF NOT EXISTS idx_telegram_links_workspace ON telegram_links (workspace_id);
`;

/**
 * PA-142 / PA-143: Document workspaces (`doc_workspaces`), derived text store metadata
 * (`doc_files`), and content-addressed file version history (`doc_file_versions`).
 *
 * Deliberately separate from `planner_workspaces`, which represents a Pocket Agent's
 * own identity and scratch/skills directory. Any agent or chat can attach to any
 * document workspace (`planner_chats.doc_workspace_id`). Derived text is stored
 * under `<dataDir>/doc-workspaces/<id>/derived/<sha256>/` and version blobs under
 * `<dataDir>/doc-workspaces/<id>/versions/<sha256>` so nothing is ever written
 * into the user's host folder and planner file tools cannot delete their own undo history.
 */
/**
 * PA-165: when someone last looked at a chat, for the status dot's "unread"
 * state. `kind` is `session` (a coding session id) or `planner` (a Pocket
 * Agent chat id); `id` is deliberately not a foreign key, for the
 * `pruneOldSessions` reason `mcp_owned_work.target_id` gives — orphans are
 * swept at boot instead. Stored server-side rather than per browser, so
 * reading a chat on the phone clears it on the desktop too.
 *
 * A named constant because it is run twice — as a migration, and as the
 * idempotent positional-migration repair in `openDatabase`.
 */
export const CHAT_READ_MARKS_DDL = `
  CREATE TABLE IF NOT EXISTS chat_read_marks (
    kind    TEXT NOT NULL,
    id      TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
`;

/**
 * PA-165: key in `settings` holding the epoch ms read tracking started. A chat
 * with no read mark counts as read up to this instant, so upgrading does not
 * light up every chat that finished a turn before the feature existed.
 */
export const CHAT_READ_MARKS_EPOCH_KEY = 'chat_read_marks_epoch';

/**
 * PA-190 (Notes 3): Durable per-vault git sync settings and status (paused,
 * interval, last sync/attempt, ahead/behind, last error, and conflict snapshot).
 */
export const NOTE_VAULT_SYNC_DDL = `
  CREATE TABLE IF NOT EXISTS note_vault_sync (
    vault_id          TEXT PRIMARY KEY REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    paused            INTEGER NOT NULL DEFAULT 0,
    interval_seconds  INTEGER NOT NULL DEFAULT 300,
    state             TEXT NOT NULL DEFAULT 'idle',
    last_sync_at      INTEGER,
    last_attempt_at   INTEGER,
    last_error        TEXT,
    ahead             INTEGER NOT NULL DEFAULT 0,
    behind            INTEGER NOT NULL DEFAULT 0,
    dirty_count       INTEGER NOT NULL DEFAULT 0,
    remote_name       TEXT,
    upstream_ref      TEXT,
    conflict_json     TEXT,
    updated_at        INTEGER NOT NULL
  );
`;

/**
 * PA-193 (Notes 6): Server-side content-addressed link and tag index per vault.
 * Strictly derived inside SQLite — never written into any vault directory or
 * `.obsidian/`. Unchanged files (`sha256` match) are skipped with zero I/O.
 */
export const NOTE_LINK_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS note_file_meta (
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    sha256         TEXT NOT NULL,
    title          TEXT NOT NULL,
    aliases_json            TEXT NOT NULL DEFAULT '[]',
    headings_json           TEXT NOT NULL DEFAULT '[]',
    blocks_json             TEXT NOT NULL DEFAULT '[]',
    frontmatter_scalars_json TEXT,
    updated_at              INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, rel_path)
  );
  CREATE INDEX IF NOT EXISTS idx_note_file_meta_ws_sha
    ON note_file_meta (workspace_id, sha256);

  CREATE TABLE IF NOT EXISTS note_tags (
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    sha256         TEXT NOT NULL,
    tag            TEXT NOT NULL,
    source         TEXT NOT NULL,
    line           INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (workspace_id, rel_path, tag, source, line)
  );
  CREATE INDEX IF NOT EXISTS idx_note_tags_ws_tag
    ON note_tags (workspace_id, tag);
  CREATE INDEX IF NOT EXISTS idx_note_tags_ws_path
    ON note_tags (workspace_id, rel_path);

  CREATE TABLE IF NOT EXISTS note_links (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id    TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    source_path     TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    syntax          TEXT NOT NULL,
    is_embed        INTEGER NOT NULL DEFAULT 0,
    raw_text        TEXT NOT NULL DEFAULT '',
    raw_target      TEXT NOT NULL,
    heading         TEXT,
    block_ref       TEXT,
    display_text    TEXT,
    line            INTEGER NOT NULL,
    start_offset    INTEGER NOT NULL,
    end_offset      INTEGER NOT NULL,
    context         TEXT NOT NULL,
    match_start     INTEGER NOT NULL DEFAULT 0,
    match_end       INTEGER NOT NULL DEFAULT 0,
    target_path     TEXT,
    in_frontmatter  INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_note_links_ws_source
    ON note_links (workspace_id, source_path);
  CREATE INDEX IF NOT EXISTS idx_note_links_ws_target
    ON note_links (workspace_id, target_path);
  CREATE INDEX IF NOT EXISTS idx_note_links_ws_sha
    ON note_links (workspace_id, sha256);

  CREATE TABLE IF NOT EXISTS note_parsed_cache (
    sha256         TEXT PRIMARY KEY,
    parsed_json    TEXT NOT NULL,
    updated_at     INTEGER NOT NULL
  );
`;

/**
 * PA-329 (Notes Knowledge Studio, Phase 3): Derived YAML frontmatter metadata
 * for Wiki Health and Systematic Learning progress (`doc_type`, `track`,
 * `track_title`, `track_order`, `mastery`, `last_reviewed`, `next_review`,
 * `last_verified`, `ingested`, `source_url`, `source_tier`, `prereqs_json`).
 * Strictly derived and rebuildable from disk; cascade-deletes on vault removal.
 */
export const NOTE_KNOWLEDGE_META_DDL = `
  CREATE TABLE IF NOT EXISTS note_knowledge_meta (
    vault_id       TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    doc_type       TEXT,
    track          TEXT,
    track_title    TEXT,
    track_order    INTEGER,
    mastery        INTEGER,
    last_reviewed  TEXT,
    next_review    TEXT,
    last_verified  TEXT,
    ingested       INTEGER,
    source_url     TEXT,
    source_tier    TEXT,
    prereqs_json   TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (vault_id, rel_path)
  );
  CREATE INDEX IF NOT EXISTS idx_note_knowledge_meta_vault_type
    ON note_knowledge_meta (vault_id, doc_type);
  CREATE INDEX IF NOT EXISTS idx_note_knowledge_meta_vault_track
    ON note_knowledge_meta (vault_id, track, track_order);
  CREATE INDEX IF NOT EXISTS idx_note_knowledge_meta_vault_source_url
    ON note_knowledge_meta (vault_id, source_url)
    WHERE source_url IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_note_knowledge_meta_vault_next_review
    ON note_knowledge_meta (vault_id, next_review)
    WHERE next_review IS NOT NULL;
`;

/**
 * PA-203 (Notes v2 Foundation): Server-side derived task index per Notes vault.
 * Strictly derived inside SQLite — never written into any vault directory or
 * `.obsidian/`. Unchanged files (`sha256` match) are skipped with zero I/O, and
 * rows cascade-delete when a vault is removed.
 */
export const NOTE_TASK_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS note_task_file_state (
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    sha256         TEXT NOT NULL,
    updated_at     INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, rel_path)
  );
  CREATE INDEX IF NOT EXISTS idx_note_task_file_state_ws_sha
    ON note_task_file_state (workspace_id, sha256);

  CREATE TABLE IF NOT EXISTS note_task_parsed_cache (
    sha256         TEXT PRIMARY KEY,
    tasks_json     TEXT NOT NULL,
    updated_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS note_tasks (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    line           INTEGER NOT NULL,
    status_char    TEXT NOT NULL,
    text           TEXT NOT NULL,
    raw_line       TEXT NOT NULL,
    due            TEXT,
    scheduled      TEXT,
    start          TEXT,
    created        TEXT,
    completion     TEXT,
    cancelled      TEXT,
    priority       TEXT,
    repeat         TEXT,
    tags_json      TEXT NOT NULL DEFAULT '[]',
    block_id       TEXT,
    sha256         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_note_tasks_ws_path
    ON note_tasks (workspace_id, rel_path, line);
  CREATE INDEX IF NOT EXISTS idx_note_tasks_ws_status
    ON note_tasks (workspace_id, status_char);
  CREATE INDEX IF NOT EXISTS idx_note_tasks_ws_due
    ON note_tasks (workspace_id, due);
  CREATE INDEX IF NOT EXISTS idx_note_tasks_ws_priority
    ON note_tasks (workspace_id, priority);
`;

/**
 * PA-281 (Epic PA-280, Notes Annotations 1/5): Derived, content-addressed
 * annotation index per Notes vault. Strictly derived from `<vault>/.annotations/`
 * sidecar files — holds no data of record, short-circuits on matching sidecar
 * `sha256`, and cascade-deletes when a vault is removed.
 */
export const NOTE_ANNOTATION_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS note_annotation_file_state (
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    note_path      TEXT NOT NULL,
    sidecar_sha256 TEXT NOT NULL,
    state          TEXT NOT NULL DEFAULT 'ok',
    updated_at     INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, note_path)
  );
  CREATE INDEX IF NOT EXISTS idx_note_annotation_file_state_ws_sha
    ON note_annotation_file_state (workspace_id, sidecar_sha256);

  CREATE TABLE IF NOT EXISTS note_annotation_index (
    workspace_id   TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    note_path      TEXT NOT NULL,
    id             TEXT NOT NULL,
    kind           TEXT NOT NULL,
    color          TEXT NOT NULL DEFAULT 'yellow',
    callout_style  TEXT,
    title          TEXT,
    quote_excerpt  TEXT NOT NULL DEFAULT '',
    updated_at     TEXT NOT NULL,
    sidecar_sha256 TEXT NOT NULL,
    PRIMARY KEY (workspace_id, note_path, id)
  );
  CREATE INDEX IF NOT EXISTS idx_note_annotation_index_ws_updated
    ON note_annotation_index (workspace_id, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_note_annotation_index_ws_kind
    ON note_annotation_index (workspace_id, kind, updated_at DESC, id DESC);
`;

/**
 * PA-195 (Notes 8): Persisted quick-capture idempotency ledger and daily-note
 * append hash chain.
 *
 * - Client-keyed rows (`capture_id = 'client:<key>'`) replay the original
 *   `NoteCaptureResponse` on timeout retries without duplicating the append or
 *   failing on already-consumed staged attachments.
 * - Daily-note capture rows (`target = 'daily'`, including server-generated
 *   `'auto:<uuid>'` keys for unkeyed callers) record the SHA-256 chain
 *   (`prev_content_sha256 -> next_content_sha256`) and exact capture block so
 *   `NotesSyncService` can perform provably lossless auto-merge ONLY when a
 *   single-file conflict on today's daily note contains zero non-capture local
 *   edits.
 */
export const NOTE_CAPTURES_DDL = `
  CREATE TABLE IF NOT EXISTS note_captures (
    vault_id            TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    capture_id          TEXT NOT NULL,
    request_fingerprint TEXT,
    target              TEXT NOT NULL,
    rel_path            TEXT NOT NULL,
    created_locally     INTEGER NOT NULL DEFAULT 0,
    prev_content_sha256 TEXT,
    next_content_sha256 TEXT NOT NULL,
    capture_block_json  TEXT,
    response_json       TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    PRIMARY KEY (vault_id, capture_id)
  );
  CREATE INDEX IF NOT EXISTS idx_note_captures_vault_path
    ON note_captures (vault_id, rel_path, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_note_captures_vault_created
    ON note_captures (vault_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_note_captures_created_at
    ON note_captures (created_at);
`;

/**
 * PA-321 (Epic PA-320): Derived SQLite FTS5 & content-addressed chunk tables
 * for cross-agent chat transcript search (coding agents + Pocket Agents).
 *
 * Strictly derived — never modifies on-disk agent transcripts and never indexes
 * PTY/shell terminal sessions (preserving the No Persistent Terminal Logs
 * invariant). Keyed on stable conversation identity (`<kind>:<agent>:<stableId>`)
 * with no FK on `sessions` so indexed rows deduplicate across resumed sessions
 * and survive `pruneOldSessions`.
 *
 * A named constant because it is run twice — as an appended migration and as
 * an idempotent repair in `openDatabase` for the positional-migration hazard.
 */
export const TRANSCRIPT_SEARCH_DDL = `
  CREATE TABLE IF NOT EXISTS transcript_sources (
    source_key           TEXT PRIMARY KEY,
    kind                 TEXT NOT NULL CHECK (kind IN ('coding', 'planner')),
    agent                TEXT NOT NULL,
    stable_id            TEXT NOT NULL,
    session_id           TEXT,
    conversation_id      TEXT,
    planner_chat_id      TEXT,
    planner_workspace_id TEXT,
    cwd                  TEXT,
    title                TEXT NOT NULL DEFAULT '',
    git_branch           TEXT,
    source_path          TEXT,
    source_mtime_ms      REAL,
    source_size          INTEGER,
    content_sha256       TEXT,
    turn_count           INTEGER NOT NULL DEFAULT 0,
    last_turn_at         INTEGER,
    updated_at           INTEGER NOT NULL,
    backfill_status      TEXT NOT NULL DEFAULT 'ok' CHECK (backfill_status IN ('ok', 'pending', 'failed')),
    backfill_error       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_kind_updated
    ON transcript_sources (kind, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_agent_updated
    ON transcript_sources (agent, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_cwd
    ON transcript_sources (cwd);
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_planner_ws
    ON transcript_sources (planner_workspace_id);
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_conversation
    ON transcript_sources (conversation_id);
  CREATE INDEX IF NOT EXISTS idx_transcript_sources_backfill
    ON transcript_sources (backfill_status, agent);

  CREATE TABLE IF NOT EXISTS transcript_chunks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source_key      TEXT NOT NULL REFERENCES transcript_sources (source_key) ON DELETE CASCADE,
    ordinal         INTEGER NOT NULL,
    turn_index      INTEGER NOT NULL,
    event_id        TEXT,
    title_snapshot  TEXT NOT NULL DEFAULT '',
    tool_summary    TEXT NOT NULL DEFAULT '',
    content         TEXT NOT NULL,
    chunk_sha256    TEXT NOT NULL,
    turn_at         INTEGER,
    updated_at      INTEGER NOT NULL,
    UNIQUE (source_key, ordinal)
  );
  CREATE INDEX IF NOT EXISTS idx_transcript_chunks_source
    ON transcript_chunks (source_key, ordinal);
  CREATE INDEX IF NOT EXISTS idx_transcript_chunks_sha256
    ON transcript_chunks (chunk_sha256);
  CREATE INDEX IF NOT EXISTS idx_transcript_chunks_turn_at
    ON transcript_chunks (turn_at);

  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_chunks_fts USING fts5(
    content,
    title_snapshot,
    tool_summary,
    content='transcript_chunks',
    content_rowid='id'
  );

  CREATE TRIGGER IF NOT EXISTS transcript_chunks_ai AFTER INSERT ON transcript_chunks BEGIN
    INSERT INTO transcript_chunks_fts (rowid, content, title_snapshot, tool_summary)
    VALUES (new.id, new.content, new.title_snapshot, new.tool_summary);
  END;
  CREATE TRIGGER IF NOT EXISTS transcript_chunks_ad AFTER DELETE ON transcript_chunks BEGIN
    INSERT INTO transcript_chunks_fts (transcript_chunks_fts, rowid, content, title_snapshot, tool_summary)
    VALUES ('delete', old.id, old.content, old.title_snapshot, old.tool_summary);
  END;
  CREATE TRIGGER IF NOT EXISTS transcript_chunks_au AFTER UPDATE ON transcript_chunks BEGIN
    INSERT INTO transcript_chunks_fts (transcript_chunks_fts, rowid, content, title_snapshot, tool_summary)
    VALUES ('delete', old.id, old.content, old.title_snapshot, old.tool_summary);
    INSERT INTO transcript_chunks_fts (rowid, content, title_snapshot, tool_summary)
    VALUES (new.id, new.content, new.title_snapshot, new.tool_summary);
  END;

  CREATE TABLE IF NOT EXISTS transcript_chunk_embeddings (
    chunk_sha256    TEXT NOT NULL,
    embedding_model TEXT NOT NULL,
    embedding       BLOB NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (chunk_sha256, embedding_model)
  );
`;

export const TRANSCRIPT_SEARCH_INDEX_MODE_KEY = 'transcript_search_index_mode';
export const TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_DAYS_KEY =
  'transcript_search_embedding_max_age_days';

export type TranscriptBackfillStatus = 'ok' | 'pending' | 'failed';

export interface TranscriptSourceRow {
  source_key: string;
  kind: 'coding' | 'planner';
  agent: string;
  stable_id: string;
  session_id: string | null;
  conversation_id: string | null;
  planner_chat_id: string | null;
  planner_workspace_id: string | null;
  cwd: string | null;
  title: string;
  git_branch: string | null;
  source_path: string | null;
  source_mtime_ms: number | null;
  source_size: number | null;
  content_sha256: string | null;
  turn_count: number;
  last_turn_at: number | null;
  updated_at: number;
  backfill_status: TranscriptBackfillStatus;
  backfill_error: string | null;
}

export interface TranscriptChunkRow {
  id: number;
  source_key: string;
  ordinal: number;
  turn_index: number;
  event_id: string | null;
  title_snapshot: string;
  tool_summary: string;
  content: string;
  chunk_sha256: string;
  turn_at: number | null;
  updated_at: number;
}

/**
 * PA-331 (Notes Knowledge Studio, Phase 5): Derived feed scout deduplication
 * ledger per Notes vault. Strictly derived cache inside SQLite — cascade-deletes
 * when a vault is removed, and enforces bounded retention (90 days max age,
 * 5,000 rows max per vault) on insert, boot, and periodic sweep.
 */
export const NOTE_FEED_SEEN_DDL = `
  CREATE TABLE IF NOT EXISTS note_feed_seen (
    vault_id  TEXT NOT NULL,
    source_id TEXT NOT NULL,
    item_key  TEXT NOT NULL,
    title     TEXT NOT NULL DEFAULT '',
    url       TEXT NOT NULL DEFAULT '',
    seen_at   INTEGER NOT NULL,
    PRIMARY KEY (vault_id, source_id, item_key),
    FOREIGN KEY (vault_id) REFERENCES doc_workspaces (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_note_feed_seen_vault_seen
    ON note_feed_seen (vault_id, seen_at DESC);
  CREATE INDEX IF NOT EXISTS idx_note_feed_seen_seen_at
    ON note_feed_seen (seen_at);
  CREATE INDEX IF NOT EXISTS idx_note_feed_seen_vault_url
    ON note_feed_seen (vault_id, url)
    WHERE url != '';
`;

/**
 * PA-340 (Knowledge Import, Phase 1): Encrypted per-source bearer tokens for
 * private feed bridges (e.g. Zhihu Bridge sidecar). Ciphertexts are encrypted
 * at rest via `apps/server/src/crypto/secret-box.ts` (`POCKETAGENT_SETTINGS_ENC_KEY`)
 * and cascade-delete when the owning Notes vault is removed. Tokens are NEVER
 * written to `.pocketagent-notes/vault.json`, revealed via API, logged, or
 * included in Hub templates.
 */
export const NOTE_FEED_SOURCE_SECRETS_DDL = `
  CREATE TABLE IF NOT EXISTS note_feed_source_secrets (
    vault_id              TEXT NOT NULL,
    source_id             TEXT NOT NULL,
    auth_token_ciphertext TEXT NOT NULL,
    bound_origin          TEXT NOT NULL DEFAULT '',
    updated_at            INTEGER NOT NULL,
    PRIMARY KEY (vault_id, source_id),
    FOREIGN KEY (vault_id) REFERENCES doc_workspaces (id) ON DELETE CASCADE
  );
`;

/**
 * PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue, permanent
 * dedup ledger, and resumable backfill/incremental sync cursors per Notes vault.
 *
 * Durability invariants:
 * - Deliberately has NO 90-day TTL (unlike `note_feed_seen`) so skipped items
 *   never resurface on future syncs.
 * - Cascade-deletes cleanly when the owning Notes vault is removed.
 * - `raw_html` is automatically nulled out whenever an item transitions to
 *   `'imported'` or `'skipped'` (enforced both in service SQL and via triggers)
 *   so `pocketagent.db` retains only lightweight dedup/decision metadata.
 */
export const NOTE_IMPORT_QUEUE_DDL = `
  CREATE TABLE IF NOT EXISTS note_import_items (
    id                 TEXT PRIMARY KEY,
    vault_id           TEXT NOT NULL,
    source_id          TEXT NOT NULL,
    external_id        TEXT NOT NULL,
    canonical_url      TEXT NOT NULL DEFAULT '',
    collection_name    TEXT NOT NULL DEFAULT '',
    item_type          TEXT NOT NULL DEFAULT '',
    title              TEXT NOT NULL DEFAULT '',
    author             TEXT NOT NULL DEFAULT '',
    voteup_count       INTEGER,
    published_at       TEXT,
    excerpt            TEXT NOT NULL DEFAULT '',
    raw_html           TEXT,
    outbound_urls_json TEXT NOT NULL DEFAULT '[]',
    status             TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'imported', 'skipped', 'deleted_upstream')),
    proposed_category  TEXT,
    chosen_category    TEXT,
    confidence         REAL,
    reason             TEXT,
    landed_path        TEXT,
    needs_refetch      INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    UNIQUE (vault_id, source_id, external_id),
    FOREIGN KEY (vault_id) REFERENCES doc_workspaces (id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_note_import_items_vault_status_updated
    ON note_import_items (vault_id, status, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_note_import_items_vault_canonical_url
    ON note_import_items (vault_id, canonical_url);

  CREATE TRIGGER IF NOT EXISTS trg_note_import_items_clear_html_insert
    AFTER INSERT ON note_import_items
    WHEN NEW.status IN ('imported', 'skipped') AND NEW.raw_html IS NOT NULL
  BEGIN
    UPDATE note_import_items SET raw_html = NULL WHERE id = NEW.id;
  END;

  CREATE TRIGGER IF NOT EXISTS trg_note_import_items_clear_html_update
    AFTER UPDATE OF status ON note_import_items
    WHEN NEW.status IN ('imported', 'skipped') AND NEW.raw_html IS NOT NULL
  BEGIN
    UPDATE note_import_items SET raw_html = NULL WHERE id = NEW.id;
  END;

  CREATE TABLE IF NOT EXISTS note_import_cursors (
    vault_id             TEXT NOT NULL,
    source_id            TEXT NOT NULL,
    backfill_next_url    TEXT,
    backfill_completed   INTEGER NOT NULL DEFAULT 0,
    incremental_next_url TEXT,
    incremental_pending  INTEGER NOT NULL DEFAULT 0,
    source_url           TEXT,
    last_sync_at         INTEGER,
    last_sync_mode       TEXT
      CHECK (last_sync_mode IS NULL OR last_sync_mode IN ('incremental', 'backfill')),
    auth_required        INTEGER NOT NULL DEFAULT 0,
    last_error           TEXT,
    PRIMARY KEY (vault_id, source_id),
    FOREIGN KEY (vault_id) REFERENCES doc_workspaces (id) ON DELETE CASCADE
  );
`;

/**
 * PA-342 (Knowledge Import, Phase 3): Derived SQLite cache for public GitHub
 * repository metadata enriched via `https://api.github.com/repos/<owner>/<repo>`
 * during materialization of `extractGithubRepos: true` categories.
 */
export const NOTE_GITHUB_REPO_CACHE_DDL = `
  CREATE TABLE IF NOT EXISTS note_github_repo_cache (
    repo_key    TEXT PRIMARY KEY,
    full_name   TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    stars       INTEGER,
    language    TEXT NOT NULL DEFAULT '',
    html_url    TEXT NOT NULL,
    fetched_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_note_github_repo_cache_fetched_at
    ON note_github_repo_cache (fetched_at DESC);
`;

/**
 * PA-342 (Knowledge Import, Phase 3 rework): Lightweight persistent status
 * ledger for vault materialization jobs so a job interrupted by a server
 * restart reports `status = 'failed'` (interrupted) rather than 404 when
 * polled after restart. Stores ONLY IDs, counts, landed paths, commit SHAs,
 * and error codes/messages (never item titles, URLs, HTML, or bodies).
 */
export const NOTE_IMPORT_JOBS_DDL = `
  CREATE TABLE IF NOT EXISTS note_import_jobs (
    job_id       TEXT PRIMARY KEY,
    vault_id     TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    summary_json TEXT NOT NULL,
    started_at   INTEGER NOT NULL,
    finished_at  INTEGER,
    FOREIGN KEY (vault_id) REFERENCES doc_workspaces (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_note_import_jobs_vault_started
    ON note_import_jobs (vault_id, started_at DESC);
`;
export const DOC_WORKSPACES_DDL = `
  CREATE TABLE IF NOT EXISTS doc_workspaces (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    path               TEXT NOT NULL UNIQUE,
    created_at         INTEGER NOT NULL,
    index_enabled                   INTEGER NOT NULL DEFAULT 1,
    auto_approve_edits              INTEGER NOT NULL DEFAULT 0,
    handwriting_recognition_enabled INTEGER NOT NULL DEFAULT 0,
    note_autocomplete_mode          TEXT NOT NULL DEFAULT 'inherit',
    note_dictation_cleanup_mode     TEXT NOT NULL DEFAULT 'inherit',
    inbox_dir                       TEXT NOT NULL DEFAULT 'inbox'
  );

  CREATE TABLE IF NOT EXISTS doc_files (
    workspace_id       TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path           TEXT NOT NULL,
    size               INTEGER NOT NULL,
    mtime_ms           REAL NOT NULL,
    sha256             TEXT NOT NULL,
    kind               TEXT NOT NULL,
    extract_status     TEXT NOT NULL,
    extract_error      TEXT,
    extracted_chars    INTEGER NOT NULL DEFAULT 0,
    pages              INTEGER,
    total_pages        INTEGER,
    truncated          INTEGER NOT NULL DEFAULT 0,
    truncated_reason   TEXT,
    stopped_at         TEXT,
    derived_paths_json TEXT NOT NULL DEFAULT '[]',
    updated_at         INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, rel_path)
  );

  CREATE INDEX IF NOT EXISTS idx_doc_files_sha256 ON doc_files (workspace_id, sha256);

  CREATE TABLE IF NOT EXISTS doc_file_versions (
    id                 TEXT PRIMARY KEY,
    workspace_id       TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path           TEXT NOT NULL,
    from_rel_path      TEXT,
    sha256             TEXT NOT NULL,
    prev_sha256        TEXT,
    size               INTEGER NOT NULL,
    prev_size          INTEGER,
    created_at         INTEGER NOT NULL,
    actor              TEXT NOT NULL,
    chat_id            TEXT,
    turn_id            TEXT,
    tool_use_id        TEXT,
    tombstone          INTEGER NOT NULL DEFAULT 0,
    summary            TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_doc_file_versions_ws_path
    ON doc_file_versions (workspace_id, rel_path, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_doc_file_versions_turn
    ON doc_file_versions (turn_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_doc_file_versions_ws_created
    ON doc_file_versions (workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS doc_chunks (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id       TEXT NOT NULL REFERENCES doc_workspaces (id) ON DELETE CASCADE,
    rel_path           TEXT NOT NULL,
    kind               TEXT NOT NULL,
    sha256             TEXT NOT NULL,
    ordinal            INTEGER NOT NULL,
    location           TEXT NOT NULL,
    content            TEXT NOT NULL,
    updated_at         INTEGER NOT NULL,
    UNIQUE (workspace_id, rel_path, ordinal)
  );

  CREATE INDEX IF NOT EXISTS idx_doc_chunks_ws_path
    ON doc_chunks (workspace_id, rel_path);
  CREATE INDEX IF NOT EXISTS idx_doc_chunks_ws_sha256
    ON doc_chunks (workspace_id, sha256, ordinal);
  CREATE INDEX IF NOT EXISTS idx_doc_chunks_sha256
    ON doc_chunks (sha256, ordinal);

  CREATE VIRTUAL TABLE IF NOT EXISTS doc_chunks_fts USING fts5(
    content,
    location,
    rel_path,
    content='doc_chunks',
    content_rowid='id'
  );

  CREATE TRIGGER IF NOT EXISTS doc_chunks_ai AFTER INSERT ON doc_chunks BEGIN
    INSERT INTO doc_chunks_fts (rowid, content, location, rel_path)
    VALUES (new.id, new.content, new.location, new.rel_path);
  END;
  CREATE TRIGGER IF NOT EXISTS doc_chunks_ad AFTER DELETE ON doc_chunks BEGIN
    INSERT INTO doc_chunks_fts (doc_chunks_fts, rowid, content, location, rel_path)
    VALUES ('delete', old.id, old.content, old.location, old.rel_path);
  END;
  CREATE TRIGGER IF NOT EXISTS doc_chunks_au AFTER UPDATE ON doc_chunks BEGIN
    INSERT INTO doc_chunks_fts (doc_chunks_fts, rowid, content, location, rel_path)
    VALUES ('delete', old.id, old.content, old.location, old.rel_path);
    INSERT INTO doc_chunks_fts (rowid, content, location, rel_path)
    VALUES (new.id, new.content, new.location, new.rel_path);
  END;

  CREATE TABLE IF NOT EXISTS doc_chunk_embeddings (
    sha256             TEXT NOT NULL,
    ordinal            INTEGER NOT NULL,
    embedding_model    TEXT NOT NULL,
    embedding          BLOB NOT NULL,
    updated_at         INTEGER NOT NULL,
    PRIMARY KEY (sha256, ordinal, embedding_model)
  );
`;

/**
 * PA-148: Pocket Agent LLM providers (`planner_providers`).
 *
 * Replaces the single `planner_llm_base_url`/`planner_llm_api_key` settings
 * pair with a table of named providers, each owning its own `planner_models`
 * rows (`ON DELETE CASCADE`). `secret_ciphertext` is encrypted at rest with
 * `POCKETAGENT_SETTINGS_ENC_KEY` via `crypto/secret-box.ts` and is nullable for
 * keyless local servers (vLLM, Ollama).
 */
export const PLANNER_PROVIDERS_DDL = `
  CREATE TABLE IF NOT EXISTS planner_providers (
    id                TEXT PRIMARY KEY,
    label             TEXT NOT NULL,
    kind              TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (kind IN ('openai-compatible', 'openai', 'anthropic', 'deepseek', 'opencode-zen', 'opencode-go', 'gemini', 'live-stt', 'audio-openai', 'image-openai', 'ideogram', 'claude-oauth', 'codex-oauth', 'gemini-oauth', 'antigravity-oauth')),
    base_url          TEXT NOT NULL,
    grpc_url          TEXT,
    endpoints_json    TEXT NOT NULL DEFAULT '["openai"]',
    secret_ciphertext TEXT,
    allow_unattended  INTEGER NOT NULL DEFAULT 0,
    sort_order        INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    last_tested_at    INTEGER,
    last_error        TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_planner_providers_sort
    ON planner_providers (sort_order, created_at);
`;

/**
 * PA-170: cached automatic project / plan → workspace route mappings.
 *
 * `webhook_id` cascades on delete because this is a cache rather than durable
 * delivery history. `git_remote` records the origin remote URL of `cwd` at
 * detection time so `validateAndPruneRouteCache` can invalidate entries when a
 * folder's git remote changes without spawning `git`.
 */
const WEBHOOK_ROUTE_CACHE_DDL = `
  CREATE TABLE IF NOT EXISTS webhook_route_cache (
    webhook_id   TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    route_key    TEXT NOT NULL,
    host_id      TEXT,
    cwd          TEXT NOT NULL,
    source       TEXT NOT NULL,
    confidence   TEXT NOT NULL,
    evidence     TEXT NOT NULL,
    detected_at  INTEGER NOT NULL,
    confirmed_at INTEGER,
    confirmed_by TEXT,
    git_remote   TEXT,
    dismissed_at INTEGER,
    PRIMARY KEY (webhook_id, route_key)
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_route_cache_webhook
    ON webhook_route_cache (webhook_id);
`;

/**
 * Exported for one test only: `cron.test.ts` builds a *genuine* historical
 * database by replaying a prefix of this array, rather than by fully migrating
 * and then rewriting `schema_version`. Rewinding a fully-migrated database
 * re-runs every migration appended after the checkpoint, so that shortcut
 * silently depended on the migration under test being the last one in the
 * array — and broke the moment another was appended (PA-10).
 */
/**
 * PA-171's columns, named once because they are added twice — by the migration
 * below and by `openDatabase`'s positional-migration repair.
 *
 * - `webhooks.host_id`: the host the top-level `cwd` is on.
 * - `webhook_deliveries.remote_host_id` / `remote_ref` / `remote_state`: where a
 *   remote run went (`session:<id>` / `chat:<id>` on that host) and what the
 *   last Hub `wait` reported while it is open. A row with `remote_ref` set is
 *   *not* a dead server's leftover at boot: the work lives on another machine,
 *   so `markStaleWebhookDeliveriesFailed` leaves it alone and the service
 *   resumes waiting on it.
 * - `webhook_issue_sessions.host_id`: the host a per-issue conversation lives
 *   on. A session id is not portable across hosts, so a host change is treated
 *   like PA-26's agent change: the row is dropped and the next run starts fresh.
 * - `mcp_client_tokens.minted_by_hub_id`: the hub credential that minted this
 *   token, if one did. Only such a token (or a hub credential itself) may carry
 *   a Hub-stated `MCP_DISPATCH_ORIGIN_META_KEY`; for every other principal the
 *   key is ignored.
 */
const PA171_REMOTE_WEBHOOK_COLUMNS: readonly { table: string; column: string }[] = [
  { table: 'webhooks', column: 'host_id' },
  { table: 'webhook_deliveries', column: 'remote_host_id' },
  { table: 'webhook_deliveries', column: 'remote_ref' },
  { table: 'webhook_deliveries', column: 'remote_state' },
  { table: 'webhook_issue_sessions', column: 'host_id' },
  { table: 'mcp_client_tokens', column: 'minted_by_hub_id' },
];

/**
 * PA-199: durable turns, persistent subagent mailbox, `check_back_in` timers,
 * and active subagent watches.
 *
 * Named constant so the migration and `openDatabase`'s idempotent repair never
 * drift apart (see the positional-migration hazard documented above).
 *
 * - `active_turns`: written when a structured session goes busy or a Pocket
 *   Agent turn passes its preconditions; deleted on the turn's real end (never
 *   on graceful shutdown when durable turns is enabled, and never when a Pocket
 *   Agent turn parks on an approval). `attempts` counts re-activations per
 *   logical turn on the same session/chat id so the crash-loop cap (> 2) always trips.
 * - `planner_mailbox`: replaces in-memory `mailboxByChat`. Rows claimed by a
 *   wake turn carry `claimed_by_turn_id` and are deleted atomically with that
 *   turn's `active_turns` row on turn *completion*, so a wake turn cut off
 *   mid-flight receives its messages again on resume rather than losing them.
 * - `planner_timers`: persists `check_back_in` timers (at most one per chat,
 *   PA-100) with a due time; overdue ones fire once at boot.
 * - `planner_subagent_watches`: records which subagents currently have an
 *   undelivered turn awaited by a parent chat, distinguishing live/unreported
 *   workers from historical subagents whose permanent `sessions.planner_chat_id`
 *   / `planner_chats.parent_chat_id` remain set forever.
 */
export const DURABLE_TURNS_DDL = `
  CREATE TABLE IF NOT EXISTS active_turns (
    kind                     TEXT NOT NULL CHECK (kind IN ('session', 'planner_chat')),
    target_id                TEXT NOT NULL,
    origin                   TEXT NOT NULL CHECK (origin IN ('human', 'webhook', 'cron', 'mcp', 'subagent', 'telegram')),
    parent_chat_id           TEXT,
    webhook_delivery_id      TEXT,
    cron_run_id              TEXT,
    started_at               INTEGER NOT NULL,
    attempts                 INTEGER NOT NULL DEFAULT 0,
    is_wake                  INTEGER NOT NULL DEFAULT 0,
    parked_kind              TEXT CHECK (parked_kind IS NULL OR parked_kind IN ('approval', 'question', 'browser_help')),
    background_commands_json TEXT,
    PRIMARY KEY (kind, target_id)
  );
  CREATE INDEX IF NOT EXISTS idx_active_turns_parent ON active_turns (parent_chat_id);

  CREATE TABLE IF NOT EXISTS planner_mailbox (
    id                 TEXT PRIMARY KEY,
    chat_id            TEXT NOT NULL,
    subagent_id        TEXT NOT NULL,
    kind               TEXT NOT NULL CHECK (kind IN ('coding_agent', 'pocket_agent', 'timer', 'jira_event')),
    status             TEXT NOT NULL,
    summary            TEXT NOT NULL,
    claimed_by_turn_id TEXT,
    created_at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_planner_mailbox_chat ON planner_mailbox (chat_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_planner_mailbox_claim ON planner_mailbox (chat_id, claimed_by_turn_id);

  CREATE TABLE IF NOT EXISTS planner_timers (
    chat_id       TEXT PRIMARY KEY,
    due_at        INTEGER NOT NULL,
    delay_seconds INTEGER NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_planner_timers_due ON planner_timers (due_at);

  CREATE TABLE IF NOT EXISTS planner_subagent_watches (
    kind           TEXT NOT NULL CHECK (kind IN ('coding_agent', 'pocket_agent')),
    subagent_id    TEXT NOT NULL,
    parent_chat_id TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    PRIMARY KEY (kind, subagent_id)
  );
  CREATE INDEX IF NOT EXISTS idx_planner_subagent_watches_parent ON planner_subagent_watches (parent_chat_id);
`;

/**
 * PA-198: single-ticket coding → review → rework orchestration ledger.
 *
 * One row per `(webhook_id, issue_key)`, reset in place when a human re-opens
 * or starts a fresh loop on the ticket (`ON DELETE CASCADE` with its webhook,
 * matching `webhook_issue_sessions`). Persists session ids, round counter,
 * server-enforced `(max_rounds + 1) * 2` action budget, `workers_skip_permissions`,
 * and pre-review git baseline (`HEAD` + `git status --porcelain`) so the loop
 * survives compaction and server restarts (PA-199).
 */
export const REVIEW_LOOPS_DDL = `
  CREATE TABLE IF NOT EXISTS review_loops (
    id                       TEXT PRIMARY KEY,
    webhook_id               TEXT NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    issue_key                TEXT NOT NULL,
    orchestrator_chat_id     TEXT NOT NULL,
    worktree_cwd             TEXT NOT NULL,
    worker_session_id        TEXT,
    worker_agent_session_id  TEXT,
    worker_agent             TEXT NOT NULL,
    worker_model             TEXT,
    reviewer_session_id      TEXT,
    reviewer_agent           TEXT,
    reviewer_model           TEXT,
    round                    INTEGER NOT NULL DEFAULT 0,
    max_rounds               INTEGER NOT NULL DEFAULT 3,
    actions_used             INTEGER NOT NULL DEFAULT 0,
    max_actions              INTEGER NOT NULL DEFAULT 8,
    state                    TEXT NOT NULL CHECK (state IN (
                               'running',
                               'awaiting_worker',
                               'awaiting_reviewer',
                               'completed',
                               'max_rounds_reached',
                               'reviewer_modified_tree',
                               'failed'
                             )),
    last_reviewer_family     TEXT,
    last_review_verdict      TEXT,
    max_rounds_hit           INTEGER NOT NULL DEFAULT 0,
    workers_skip_permissions INTEGER NOT NULL DEFAULT 0,
    reviewer_baseline_head   TEXT,
    reviewer_baseline_status TEXT,
    reviewer_baseline_refs   TEXT,
    current_labels_json      TEXT,
    bot_comment_ids_json     TEXT,
    failed_reviewers_json    TEXT,
    jira_transitioned_in_review INTEGER NOT NULL DEFAULT 0,
    jira_removed_agent_ready    INTEGER NOT NULL DEFAULT 0,
    delivery_id              TEXT,
    error                    TEXT,
    created_at               INTEGER NOT NULL,
    updated_at               INTEGER NOT NULL,
    finished_at              INTEGER,
    UNIQUE (webhook_id, issue_key)
  );
  CREATE INDEX IF NOT EXISTS idx_review_loops_chat ON review_loops (orchestrator_chat_id);
  CREATE INDEX IF NOT EXISTS idx_review_loops_issue ON review_loops (issue_key, state, finished_at DESC);
`;

/**
 * PA-200: epic orchestration ledger (`epic_orchestrations` +
 * `epic_orchestration_children`).
 *
 * One parent row per `(webhook_id, epic_key)` tracking the server-prepared epic
 * worktree, orchestrator chat, optional epic-wide review loop state, scaled
 * `children × (max_rounds + 1) × 2` action budget, and pre-review git baseline.
 * Child rows persist the dependency-ordered child list, per-child state, worker
 * session id, last verdict, commits, and observed labels (so `agent-ready`
 * refusal and PA-197 echo suppression across both the epic AND every child are
 * server-enforced and durable across compaction and PA-199 restarts).
 */
export const EPIC_ORCHESTRATIONS_DDL = `
  CREATE TABLE IF NOT EXISTS epic_orchestrations (
    id                       TEXT PRIMARY KEY,
    webhook_id               TEXT NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    epic_key                 TEXT NOT NULL,
    orchestrator_chat_id     TEXT NOT NULL,
    worktree_cwd             TEXT NOT NULL,
    branch_name              TEXT NOT NULL,
    base_commit              TEXT,
    review_enabled           INTEGER NOT NULL DEFAULT 0,
    epic_link_field_id       TEXT NOT NULL DEFAULT 'parent',
    default_worker_agent     TEXT NOT NULL,
    default_worker_model     TEXT,
    reviewer_session_id      TEXT,
    reviewer_agent           TEXT,
    reviewer_model           TEXT,
    round                    INTEGER NOT NULL DEFAULT 0,
    max_rounds               INTEGER NOT NULL DEFAULT 3,
    actions_used             INTEGER NOT NULL DEFAULT 0,
    max_actions              INTEGER NOT NULL DEFAULT 8,
    plan_locked              INTEGER NOT NULL DEFAULT 0,
    jira_verified            INTEGER NOT NULL DEFAULT 0,
    prefetch_mode            TEXT,
    prefetch_note            TEXT,
    state                    TEXT NOT NULL CHECK (state IN (
                               'planning',
                               'running',
                               'awaiting_worker',
                               'awaiting_reviewer',
                               'completed',
                               'max_rounds_reached',
                               'reviewer_modified_tree',
                               'failed'
                             )),
    active_child_key         TEXT,
    last_reviewer_family     TEXT,
    last_review_verdict      TEXT,
    max_rounds_hit           INTEGER NOT NULL DEFAULT 0,
    workers_skip_permissions INTEGER NOT NULL DEFAULT 0,
    reviewer_baseline_head   TEXT,
    reviewer_baseline_status TEXT,
    reviewer_baseline_refs   TEXT,
    current_labels_json      TEXT,
    bot_comment_ids_json     TEXT,
    reviewer_session_ids_json TEXT,
    failed_reviewers_json    TEXT,
    jira_transitioned_in_review INTEGER NOT NULL DEFAULT 0,
    jira_removed_agent_ready    INTEGER NOT NULL DEFAULT 0,
    delivery_id              TEXT,
    error                    TEXT,
    created_at               INTEGER NOT NULL,
    updated_at               INTEGER NOT NULL,
    finished_at              INTEGER,
    UNIQUE (webhook_id, epic_key)
  );
  CREATE INDEX IF NOT EXISTS idx_epic_orchestrations_chat ON epic_orchestrations (orchestrator_chat_id);
  CREATE INDEX IF NOT EXISTS idx_epic_orchestrations_epic ON epic_orchestrations (epic_key, state, finished_at DESC);

  CREATE TABLE IF NOT EXISTS epic_orchestration_children (
    id                       TEXT PRIMARY KEY,
    orchestration_id         TEXT NOT NULL REFERENCES epic_orchestrations (id) ON DELETE CASCADE,
    child_key                TEXT NOT NULL,
    ordinal                  INTEGER NOT NULL,
    summary                  TEXT,
    depends_on_json          TEXT NOT NULL DEFAULT '[]',
    labels_json              TEXT NOT NULL DEFAULT '[]',
    state                    TEXT NOT NULL CHECK (state IN (
                               'pending',
                               'skipped_done',
                               'skipped_agent_ready',
                               'in_progress',
                               'awaiting_worker',
                               'in_review',
                               'needs_changes',
                               'complete',
                               'blocked',
                               'failed'
                             )),
    worker_session_id        TEXT,
    worker_agent_session_id  TEXT,
    worker_agent             TEXT,
    worker_model             TEXT,
    last_verdict             TEXT,
    commits_json             TEXT NOT NULL DEFAULT '[]',
    pending_approval         INTEGER NOT NULL DEFAULT 0,
    error                    TEXT,
    created_at               INTEGER NOT NULL,
    updated_at               INTEGER NOT NULL,
    UNIQUE (orchestration_id, child_key)
  );
  CREATE INDEX IF NOT EXISTS idx_epic_orchestration_children_orch ON epic_orchestration_children (orchestration_id, ordinal);
  CREATE INDEX IF NOT EXISTS idx_epic_orchestration_children_key ON epic_orchestration_children (child_key);

  CREATE TABLE IF NOT EXISTS epic_orchestration_echo_keys (
    orchestration_id         TEXT NOT NULL REFERENCES epic_orchestrations (id) ON DELETE CASCADE,
    issue_key                TEXT NOT NULL,
    settled_at               INTEGER,
    PRIMARY KEY (orchestration_id, issue_key)
  );
  CREATE INDEX IF NOT EXISTS idx_epic_echo_keys_issue ON epic_orchestration_echo_keys (issue_key, settled_at DESC);
`;

/**
 * PA-215 (Page Watch Phase 1): `pax_` extension tokens, active/stopped watch
 * metadata, and sha256 question deduplication fingerprints.
 *
 * Page text is deliberately never stored in SQLite: deltas live only in the
 * owning chat's JSONL transcript (`page_delta` events) and die with the chat.
 */
export const PAGE_WATCH_DDL = `
  CREATE TABLE IF NOT EXISTS page_watch_tokens (
    id           TEXT PRIMARY KEY,
    label        TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_seen_ip TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_page_watch_tokens_created_at ON page_watch_tokens (created_at);

  CREATE TABLE IF NOT EXISTS page_watches (
    id                  TEXT PRIMARY KEY,
    chat_id             TEXT NOT NULL UNIQUE,
    workspace_id        TEXT NOT NULL,
    preset              TEXT NOT NULL,
    extraction_model_id TEXT,
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
    tab_id              INTEGER,
    delta_count         INTEGER NOT NULL DEFAULT 0,
    question_count      INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    last_delta_at       INTEGER,
    stopped_at          INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_page_watches_chat_id ON page_watches (chat_id);
  CREATE INDEX IF NOT EXISTS idx_page_watches_status ON page_watches (status);

  CREATE TABLE IF NOT EXISTS page_watch_seen_questions (
    watch_id    TEXT NOT NULL REFERENCES page_watches (id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    question_id TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'pinned', 'dismissed')),
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER,
    PRIMARY KEY (watch_id, fingerprint)
  );
  CREATE INDEX IF NOT EXISTS idx_page_watch_seen_questions_qid ON page_watch_seen_questions (watch_id, question_id);

  CREATE TABLE IF NOT EXISTS page_watch_tabs (
    watch_id    TEXT NOT NULL REFERENCES page_watches (id) ON DELETE CASCADE,
    tab_id      INTEGER NOT NULL,
    added_at    INTEGER NOT NULL,
    PRIMARY KEY (watch_id, tab_id)
  );
`;

/**
 * PA-225: WebAuthn passkeys for browser login (`auth_passkeys`).
 *
 * A named constant because it is run twice — as an appended migration and as
 * the idempotent positional-migration repair in `openDatabase` — matching
 * `MCP_SERVER_DDL` and `PAGE_WATCH_DDL`. Public keys only; nothing secret.
 */
export const AUTH_PASSKEYS_DDL = `
  CREATE TABLE IF NOT EXISTS auth_passkeys (
    id              TEXT PRIMARY KEY,
    credential_id   TEXT NOT NULL UNIQUE,
    rp_id           TEXT NOT NULL,
    public_key      BLOB NOT NULL,
    counter         INTEGER NOT NULL DEFAULT 0,
    transports_json TEXT NOT NULL DEFAULT '[]',
    device_type     TEXT NOT NULL DEFAULT 'singleDevice',
    backed_up       INTEGER NOT NULL DEFAULT 0,
    label           TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    last_used_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_auth_passkeys_rp_id ON auth_passkeys (rp_id);
  CREATE INDEX IF NOT EXISTS idx_auth_passkeys_created_at ON auth_passkeys (created_at);
`;

/**
 * PA-231: per-(agent, cwd) cache of the last `commands_available` snapshot
 * emitted by a live structured session.
 *
 * Keyed by `(agent_id, cwd)` rather than a single column on `agent_defaults`
 * because project-scoped commands (e.g. Claude `.claude/commands/`, opencode
 * custom commands) differ by working directory: running a session in repo B
 * must not overwrite repo A's cached list. Read-only on `GET /api/agents/:id/commands`
 * so finished chats and new composers get a `/` picker without spawning the CLI.
 */
export const AGENT_COMMANDS_CACHE_DDL = `
  CREATE TABLE IF NOT EXISTS agent_commands_cache (
    agent_id      TEXT NOT NULL,
    cwd           TEXT NOT NULL,
    commands_json TEXT NOT NULL,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (agent_id, cwd)
  );
  CREATE INDEX IF NOT EXISTS idx_agent_commands_cache_agent_updated
    ON agent_commands_cache (agent_id, updated_at DESC);
`;

/**
 * PA-242: Server-side human-submitted prompt history for cross-device recall
 * and inline ghost-text autocomplete. Scoped to `'planner'` or
 * `'code:<projectRoot>'` (worktrees rolled up to the main checkout).
 *
 * Unique on `(scope, text)` so re-sending a prompt bumps `last_used_at` and
 * `use_count` rather than duplicating it. Only human-entered prompts submitted
 * through `PromptBox` enter this table.
 */
export const PROMPT_HISTORY_DDL = `
  CREATE TABLE IF NOT EXISTS prompt_history (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    scope        TEXT NOT NULL,
    text         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    use_count    INTEGER NOT NULL DEFAULT 1,
    UNIQUE(scope, text)
  );
  CREATE INDEX IF NOT EXISTS idx_prompt_history_scope_recency
    ON prompt_history (scope, last_used_at DESC, id DESC);
`;

/**
 * PA-246: Daily aggregate autocomplete metrics per
 * (day, source, model_id, wire_mode, device, context_level).
 *
 * `model_id` and `wire_mode` store `''` when absent (null) so SQLite's
 * composite PRIMARY KEY handles `ON CONFLICT DO UPDATE` atomically without
 * NULL-inequality duplicates; the store converts `''` <-> `null` at its edge.
 * Retention: 90 days, pruned at boot and by the periodic sweep.
 */
export const AUTOCOMPLETE_METRICS_DDL = `
  CREATE TABLE IF NOT EXISTS autocomplete_metrics (
    day                 TEXT NOT NULL,
    source              TEXT NOT NULL,
    model_id            TEXT NOT NULL DEFAULT '',
    wire_mode           TEXT NOT NULL DEFAULT '',
    device              TEXT NOT NULL,
    context_level       TEXT NOT NULL DEFAULT 'basic',
    shown               INTEGER NOT NULL DEFAULT 0,
    accepted_full       INTEGER NOT NULL DEFAULT 0,
    accepted_partial    INTEGER NOT NULL DEFAULT 0,
    accepted_chars      INTEGER NOT NULL DEFAULT 0,
    dismissed           INTEGER NOT NULL DEFAULT 0,
    typed_through       INTEGER NOT NULL DEFAULT 0,
    typed_through_chars INTEGER NOT NULL DEFAULT 0,
    diverged            INTEGER NOT NULL DEFAULT 0,
    req_answered        INTEGER NOT NULL DEFAULT 0,
    req_empty           INTEGER NOT NULL DEFAULT 0,
    req_filtered        INTEGER NOT NULL DEFAULT 0,
    req_error           INTEGER NOT NULL DEFAULT 0,
    req_timeout         INTEGER NOT NULL DEFAULT 0,
    req_skipped         INTEGER NOT NULL DEFAULT 0,
    lat_le_50           INTEGER NOT NULL DEFAULT 0,
    lat_le_100          INTEGER NOT NULL DEFAULT 0,
    lat_le_150          INTEGER NOT NULL DEFAULT 0,
    lat_le_250          INTEGER NOT NULL DEFAULT 0,
    lat_le_400          INTEGER NOT NULL DEFAULT 0,
    lat_le_600          INTEGER NOT NULL DEFAULT 0,
    lat_le_1000         INTEGER NOT NULL DEFAULT 0,
    lat_le_2000         INTEGER NOT NULL DEFAULT 0,
    lat_le_5000         INTEGER NOT NULL DEFAULT 0,
    lat_gt_5000         INTEGER NOT NULL DEFAULT 0,
    lat_sum_ms          INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, source, model_id, wire_mode, device, context_level)
  );
  CREATE INDEX IF NOT EXISTS idx_autocomplete_metrics_day
    ON autocomplete_metrics (day);
`;

/**
 * PA-246: Bounded event log ring buffer (20,000 rows and 14 days, whichever is
 * smaller) for analysing autocomplete quality and latency.
 *
 * `typed_text` and `suggestion_text` are strictly NULL unless the operator
 * explicitly opted in via `autocompleteLogText`; text is never written to
 * server logs.
 */
export const AUTOCOMPLETE_EVENTS_DDL = `
  CREATE TABLE IF NOT EXISTS autocomplete_events (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ts                  INTEGER NOT NULL,
    request_id          TEXT,
    source              TEXT NOT NULL,
    model_id            TEXT,
    wire_mode           TEXT,
    device              TEXT NOT NULL,
    context_level       TEXT NOT NULL DEFAULT 'basic',
    outcome             TEXT NOT NULL,
    suggestion_chars    INTEGER NOT NULL DEFAULT 0,
    suggestion_words    INTEGER NOT NULL DEFAULT 0,
    typed_prefix_chars  INTEGER NOT NULL DEFAULT 0,
    visible_ms          INTEGER,
    accept_after_ms     INTEGER,
    accepted_chars      INTEGER NOT NULL DEFAULT 0,
    typed_through_chars INTEGER NOT NULL DEFAULT 0,
    latency_ms          INTEGER,
    typed_text          TEXT,
    suggestion_text     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_autocomplete_events_ts
    ON autocomplete_events (ts DESC, id DESC);
`;

export const PINNED_ITEMS_DDL = `
CREATE TABLE IF NOT EXISTS pinned_items (
  kind       TEXT NOT NULL,
  id         TEXT NOT NULL,
  pinned_at  INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
`;

export const STARRED_NOTES_DDL = `
CREATE TABLE IF NOT EXISTS starred_notes (
  vault_id   TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  starred_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, rel_path)
);
`;

/**
 * PA-259: CI server connections (Bamboo + Forgejo schema; Bamboo client in PA-259,
 * Forgejo client in PA-260). Tokens are stored strictly as AES-256-GCM
 * `secret-box` ciphertext; never revealed over HTTP or written to logs.
 */
export const CI_CONNECTIONS_DDL = `
CREATE TABLE IF NOT EXISTS ci_connections (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('bamboo', 'forgejo')),
  label             TEXT NOT NULL,
  base_url          TEXT NOT NULL,
  ssh_host          TEXT,
  secret_ciphertext TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  last_tested_at    INTEGER,
  last_error        TEXT
);
`;

/**
 * PA-259: Persisted agent-push build watches (survives server restarts,
 * 24 h retention). Stores IDs, keys, states, timing, and sanitized URLs ONLY —
 * never commit messages, Bamboo triggerSentence/buildReason, or Forgejo
 * title/event_payload text.
 */
export const CI_WATCHES_DDL = `
CREATE TABLE IF NOT EXISTS ci_watches (
  id              TEXT PRIMARY KEY,
  repo_path       TEXT NOT NULL,
  repo_name       TEXT NOT NULL,
  remote          TEXT NOT NULL,
  remote_url      TEXT,
  branch          TEXT NOT NULL,
  sha             TEXT NOT NULL,
  pushed_at       INTEGER NOT NULL,
  chat_kind       TEXT NOT NULL CHECK (chat_kind IN ('session', 'planner')),
  session_id      TEXT,
  conversation_id TEXT,
  chat_id         TEXT,
  chat_title      TEXT NOT NULL,
  state           TEXT NOT NULL,
  builds_json     TEXT NOT NULL DEFAULT '[]',
  started_at      INTEGER,
  finished_at     INTEGER,
  seen_at         INTEGER,
  notified_state  TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ci_watches_pushed_at
  ON ci_watches (pushed_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ci_watches_dedup
  ON ci_watches (repo_path, remote, branch, sha);
`;

const PA199_SESSION_COLUMNS: readonly { column: string; ddl: string }[] = [
  { column: 'model', ddl: 'ALTER TABLE sessions ADD COLUMN model TEXT' },
  { column: 'effort', ddl: 'ALTER TABLE sessions ADD COLUMN effort TEXT' },
  { column: 'effort_set', ddl: 'ALTER TABLE sessions ADD COLUMN effort_set INTEGER NOT NULL DEFAULT 0' },
  { column: 'mode', ddl: 'ALTER TABLE sessions ADD COLUMN mode TEXT' },
  {
    column: 'explicit_skip_permissions',
    ddl: 'ALTER TABLE sessions ADD COLUMN explicit_skip_permissions INTEGER NOT NULL DEFAULT 0',
  },
  {
    column: 'attach_fleet_mcp',
    ddl: 'ALTER TABLE sessions ADD COLUMN attach_fleet_mcp INTEGER NOT NULL DEFAULT 0',
  },
];

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE IF NOT EXISTS sessions (
    id               TEXT PRIMARY KEY,
    title            TEXT NOT NULL,
    agent            TEXT NOT NULL,
    command          TEXT NOT NULL,
    args_json        TEXT NOT NULL DEFAULT '[]',
    cwd              TEXT NOT NULL,
    env_keys_json    TEXT NOT NULL DEFAULT '[]',
    status           TEXT NOT NULL,
    pid              INTEGER,
    cols             INTEGER NOT NULL,
    rows             INTEGER NOT NULL,
    exit_code        INTEGER,
    exit_signal      INTEGER,
    created_at       INTEGER NOT NULL,
    started_at       INTEGER,
    ended_at         INTEGER,
    last_activity_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_created_at ON sessions (created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);

  CREATE TABLE IF NOT EXISTS auth_sessions (
    id           TEXT PRIMARY KEY,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    user_agent   TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires_at ON auth_sessions (expires_at);
  `,
  // Durable backends: record which one owns a session and how to find the
  // process again after a restart.
  `
  ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'direct';
  ALTER TABLE sessions ADD COLUMN external_id TEXT;

  CREATE INDEX IF NOT EXISTS idx_sessions_external_id ON sessions (external_id);
  `,
  // Structured sessions: how the session is driven, and the agent's own
  // conversation id so a restarted server can offer to resume it.
  `
  ALTER TABLE sessions ADD COLUMN transport TEXT NOT NULL DEFAULT 'terminal';
  ALTER TABLE sessions ADD COLUMN agent_session_id TEXT;
  `,
  // What the user has chosen not to see.
  //
  // `project_visibility` records *decisions*, not a hidden list: build-output
  // directories are hidden by default, so unhiding one has to be storable too.
  // A row here always wins over the default patterns, in either direction.
  //
  // `hidden_chats` is keyed on the agent's conversation id rather than a
  // session id, because the transcript is what would otherwise bring a removed
  // chat back on the next scan of disk.
  `
  CREATE TABLE IF NOT EXISTS project_visibility (
    cwd        TEXT PRIMARY KEY,
    hidden     INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hidden_chats (
    conversation_id TEXT PRIMARY KEY,
    created_at      INTEGER NOT NULL
  );
  `,
  // Folders the user has added, and a place to remember one-off facts such as
  // whether the initial seed from configuration has already happened.
  //
  // Workspaces moved out of the environment so they can be managed from the
  // UI. Configuration now only *seeds* this table on first run: editing
  // `.env` afterwards would otherwise silently fight what the user added.
  `
  CREATE TABLE IF NOT EXISTS workspaces (
    path     TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // Per-session opt-in to bypass approvals. Off by default (see
  // structured-session.ts / claude.ts): recorded so the session list and the
  // live session view can show it persistently rather than only at creation.
  `
  ALTER TABLE sessions ADD COLUMN skip_permissions INTEGER NOT NULL DEFAULT 0;
  `,
  // Durable identity for an adopted tmux pane. Before this, `adoptTargetId`
  // only ever lived on the create request long enough to resolve which pane
  // to attach to — nothing tied a session row back to that pane afterwards,
  // so detaching and re-attaching from the Shell dialog minted an unrelated
  // new row every time instead of reusing the one that already represented
  // this pane. See `ProjectService`'s grouping in `projects/index.ts`.
  `
  ALTER TABLE sessions ADD COLUMN adopt_target_id TEXT;
  `,
  // Per-agent "last observed live" model/effort cache.
  //
  // Not a user-configured default: a value that updates itself every time a
  // *live* session reports what it's actually running (see
  // `SessionManager.wire`'s `model_changed`/`effort_changed`/`models_available`
  // handling), the same way `derivedTitle` mirrors reality rather than being
  // set by hand. Nothing about model choice is knowable before a session
  // exists — the Claude Agent SDK cannot report a model catalog without a
  // running process — so this is the only way a brand-new session's composer
  // can show (and pre-select) a model at all. Keyed on agent id, not global:
  // different agent CLIs have different model catalogs and effort
  // vocabularies (see `EffortLevel`'s doc comment), so a cached value from one
  // must never leak into another's picker.
  `
  CREATE TABLE IF NOT EXISTS agent_defaults (
    agent_id    TEXT PRIMARY KEY,
    model       TEXT,
    effort      TEXT,
    models_json TEXT,
    updated_at  INTEGER NOT NULL
  );
  `,
  // Scheduled jobs, and the history of what they did.
  //
  // `cron_expr` is the only part of the schedule the scheduler ever reads.
  // `preset_json` is a descriptor of which picker built it (hourly/daily/
  // weekly/monthly at a time), kept solely so the editor can re-open the
  // picker the job was created with instead of dumping the user into the raw
  // expression field. It is never the source of truth: every write recompiles
  // `cron_expr` from it, so the two cannot drift, and a later change to the
  // compiler cannot silently retime a job that already exists.
  //
  // `time_zone` is an IANA name, not a UTC offset, because an offset does not
  // survive DST — and it is per job rather than server-wide, because a server
  // running in UTC still has to honour somebody's local 9am.
  //
  // `effort_set` exists because SQL has one NULL and `CreateSessionRequest`
  // has two absences: an omitted `effort` means "whatever was cached for this
  // agent", an explicit `null` means "the model's own default". Collapsing the
  // two would silently change what a job runs with.
  //
  // `skip_permissions` defaults to 1 here and to 0 everywhere else in this
  // schema. That inversion is deliberate and is documented in CLAUDE.md as an
  // override rather than left to be discovered: a scheduled job is unattended
  // by definition, so approvals routed to a browser nobody is looking at just
  // park the run forever. The invariant that matters still holds — with this
  // 0, an unanswered approval never decays into an allow; the run simply waits.
  //
  // `cron_runs.job_id` is ON DELETE SET NULL, not CASCADE: deleting a job must
  // not erase the record of what it already did, the same discipline that
  // stops "Remove" from deleting a transcript. That is also why `job_name` and
  // `agent` are copied onto every run row — an orphaned run still has to
  // describe itself, and renaming a job must not rewrite what its old runs say
  // they were.
  //
  // `session_id` is deliberately NOT a foreign key. `pruneOldSessions` and
  // `SessionManager.forget` both delete session rows out from under us; a
  // CASCADE there would quietly destroy run history, and a RESTRICT would make
  // pruning fail. A run whose session row is gone renders as "no longer
  // available" instead of vanishing, and `agent_session_id` is kept alongside
  // as the last-resort link to the transcript still on disk.
  `
  CREATE TABLE IF NOT EXISTS cron_jobs (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    enabled          INTEGER NOT NULL DEFAULT 1,

    cron_expr        TEXT NOT NULL,
    time_zone        TEXT NOT NULL,
    schedule_kind    TEXT NOT NULL,
    preset_json      TEXT,

    cwd              TEXT NOT NULL,
    agent            TEXT NOT NULL,
    worktree_mode    TEXT NOT NULL DEFAULT 'none',
    model            TEXT,
    effort           TEXT,
    effort_set       INTEGER NOT NULL DEFAULT 0,
    skip_permissions INTEGER NOT NULL DEFAULT 1,
    prompt           TEXT NOT NULL,
    overlap_policy   TEXT NOT NULL DEFAULT 'skip',

    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    next_run_at      INTEGER,
    last_run_at      INTEGER,
    last_run_status  TEXT,
    last_error       TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_cron_jobs_due ON cron_jobs (enabled, next_run_at);
  CREATE INDEX IF NOT EXISTS idx_cron_jobs_cwd ON cron_jobs (cwd);

  CREATE TABLE IF NOT EXISTS cron_runs (
    id               TEXT PRIMARY KEY,
    job_id           TEXT REFERENCES cron_jobs (id) ON DELETE SET NULL,
    job_name         TEXT NOT NULL,
    agent            TEXT NOT NULL,
    status           TEXT NOT NULL,
    trigger          TEXT NOT NULL,
    scheduled_for    INTEGER NOT NULL,
    started_at       INTEGER NOT NULL,
    finished_at      INTEGER,
    session_id       TEXT,
    agent_session_id TEXT,
    cwd              TEXT,
    error            TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs (job_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_cron_runs_started ON cron_runs (started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_cron_runs_conversation ON cron_runs (agent_session_id);
  `,
  // Inbound webhooks, the deliveries they received, and the per-issue
  // conversations they keep.
  //
  // Deliberately not folded into `cron_jobs`/`cron_runs` even though both end up
  // in the same run pipeline (`runs/executor.ts`, called from both services). A
  // delivery has to record a payload, a signature verdict, an event type, an
  // issue key and a body hash — none of which a scheduled firing has any use
  // for, and several of which need their own indexes.
  //
  // `secret` is stored in PLAINTEXT and there is no way around it. HMAC is a
  // keyed MAC: verifying sha256(secret, rawBody) requires the key material
  // itself, so hashing it here would make the primary auth mode
  // unimplementable. `auth_token_hash` is the contrast that proves the point —
  // a bearer token is verified by hashing whatever the sender presented, so it
  // is stored hashed and is never recoverable. Both are shown to the user at
  // creation; the read DTO exposes neither, and `secret` comes back only from an
  // explicit, rate-limited, logged reveal.
  //
  // `skip_permissions` defaults to 0 here, unlike `cron_jobs`. That is not an
  // oversight and it is documented in CLAUDE.md: a scheduled job's inverted
  // default rests on "nobody is awake at 3am", but only half of that transfers.
  // A cron job's prompt is written by the operator; a webhook's is built partly
  // from text a stranger typed into Jira, so inheriting the inversion would be
  // exactly the quiet default flip the first invariant forbids.
  //
  // `filter_json` is one blob rather than five columns for the same reason
  // `preset_json` is: the filter is type-specific (`type = 'jira'` today) and is
  // validated as a whole by a Zod schema on the way in. Nothing ever queries
  // inside it — filters are evaluated in memory against one payload, never
  // across rows.
  //
  // `body_hash` holds sha256 of the raw request body and is the real idempotency
  // key. The obvious choice, Jira's own `X-Atlassian-Webhook-Identifier`, is a
  // *header*, therefore outside the HMAC, therefore attacker-mutable: a captured
  // delivery could be replayed forever with a fresh identifier, the signature
  // would still verify, the uniqueness index would never fire, and an agent
  // would start every time. The header is kept in `delivery_header` as a log
  // hint only. The unique index on (webhook_id, body_hash) is the mechanism:
  // the insert *is* the claim, so there is no read-then-write race and it
  // survives a restart, which an in-memory set does not. SQLite treats NULLs as
  // distinct in a unique index, so orphaned rows whose webhook_id went NULL can
  // never collide with each other.
  //
  // `webhook_deliveries.webhook_id` is ON DELETE SET NULL and carries copies of
  // `webhook_name`/`agent`/`skip_permissions_enabled`, exactly like `cron_runs`:
  // deleting a webhook must not erase the record of what it already ran, and
  // turning the approval toggle off today must not retroactively make last
  // week's bypassed deliveries look supervised. `session_id` is again NOT a
  // foreign key — `pruneOldSessions` and `SessionManager.forget` delete session
  // rows out from under it.
  //
  // `webhook_issue_sessions` is the one table here that CASCADEs, because it is
  // a *cache*, not history: it remembers which conversation and which worktree
  // an issue key is being handled in, so `conversation_mode = 'per-issue'` can
  // resume rather than start over. Deriving that from `webhook_deliveries`
  // instead would have been one fewer table but would tie conversation
  // continuity to delivery retention — the pruner would silently start a fresh
  // conversation for a busy issue. A row here outliving its webhook would be
  // meaningless, hence CASCADE.
  `
  CREATE TABLE IF NOT EXISTS webhooks (
    id                   TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    slug                 TEXT NOT NULL UNIQUE,
    enabled              INTEGER NOT NULL DEFAULT 1,
    type                 TEXT NOT NULL DEFAULT 'jira',

    auth_mode            TEXT NOT NULL DEFAULT 'hmac',
    secret               TEXT NOT NULL,
    auth_token_hash      TEXT,
    secret_set_at        INTEGER NOT NULL,

    filter_json          TEXT NOT NULL DEFAULT '{}',

    cwd                  TEXT NOT NULL,
    agent                TEXT NOT NULL,
    worktree_mode        TEXT NOT NULL DEFAULT 'none',
    model                TEXT,
    effort               TEXT,
    effort_set           INTEGER NOT NULL DEFAULT 0,
    skip_permissions     INTEGER NOT NULL DEFAULT 0,
    prompt_template      TEXT NOT NULL,
    conversation_mode    TEXT NOT NULL DEFAULT 'per-delivery',
    overlap_policy       TEXT NOT NULL DEFAULT 'skip',
    max_concurrent       INTEGER NOT NULL DEFAULT 2,
    debounce_seconds     INTEGER NOT NULL DEFAULT 0,
    store_payloads       INTEGER NOT NULL DEFAULT 1,

    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    last_delivery_at     INTEGER,
    last_delivery_status TEXT,
    last_error           TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_webhooks_cwd ON webhooks (cwd);

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id                       TEXT PRIMARY KEY,
    webhook_id               TEXT REFERENCES webhooks (id) ON DELETE SET NULL,
    webhook_name             TEXT NOT NULL,
    agent                    TEXT NOT NULL,
    status                   TEXT NOT NULL,
    trigger                  TEXT NOT NULL DEFAULT 'delivery',

    body_hash                TEXT,
    delivery_header          TEXT,

    event                    TEXT,
    event_type               TEXT,
    -- issue_key/project_key hold a Bamboo planKey/derived-project-key for a
    -- type: 'bamboo' webhook -- reused rather than migrated to a neutral name.
    issue_key                TEXT,
    project_key              TEXT,
    actor                    TEXT,

    signature_state          TEXT NOT NULL,
    skip_permissions_enabled INTEGER NOT NULL DEFAULT 0,

    payload_json             TEXT,
    payload_bytes            INTEGER NOT NULL DEFAULT 0,
    payload_truncated        INTEGER NOT NULL DEFAULT 0,
    rendered_prompt          TEXT,
    reason                   TEXT,

    received_at              INTEGER NOT NULL,
    started_at               INTEGER,
    finished_at              INTEGER,
    session_id               TEXT,
    agent_session_id         TEXT,
    cwd                      TEXT,
    error                    TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_deliveries_idem
    ON webhook_deliveries (webhook_id, body_hash);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook
    ON webhook_deliveries (webhook_id, received_at DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received
    ON webhook_deliveries (received_at DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_conversation
    ON webhook_deliveries (agent_session_id);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_issue
    ON webhook_deliveries (webhook_id, issue_key, received_at DESC);

  CREATE TABLE IF NOT EXISTS webhook_issue_sessions (
    webhook_id       TEXT NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    issue_key        TEXT NOT NULL,
    agent_session_id TEXT,
    session_id       TEXT,
    cwd              TEXT NOT NULL,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    PRIMARY KEY (webhook_id, issue_key)
  );

  CREATE INDEX IF NOT EXISTS idx_webhook_issue_sessions_updated
    ON webhook_issue_sessions (updated_at);
  `,
  // Per-project routing for inbound webhooks: `projectKey -> cwd`, one JSON
  // blob for the same reason `filter_json` is — type-specific, validated as a
  // whole by Zod, never queried inside. `'[]'` (no routing configured) means
  // every delivery keeps running in the webhook's own `cwd`, so this migration
  // changes no existing webhook's behaviour.
  `
  ALTER TABLE webhooks ADD COLUMN project_map_json TEXT NOT NULL DEFAULT '[]';
  `,
  // Calls to POST /api/hooks/:slug that matched no runnable webhook: either the
  // slug does not exist, or it does but the webhook is disabled. The two cases
  // share one table and one code path deliberately, because the load-bearing
  // invariant is that they must stay indistinguishable *from outside* —
  // recording them identically here (one INSERT either way, before the
  // identical 404 is returned) keeps the work profile symmetric rather than
  // opening a new server-side timing difference between "wrong slug" and
  // "right slug, off".
  //
  // Never a payload, a signature, or any other request data: this row exists
  // purely so an operator can see "something hit this endpoint and nothing was
  // listening", not to audit the request. `webhook_id`/`webhook_name` are only
  // ever populated for the disabled case and are copied at hit time so the row
  // still describes itself if the webhook is later deleted — the same
  // discipline `webhook_deliveries.webhook_name` already follows.
  //
  // A separate table rather than folding into `webhook_deliveries`: that
  // table's `webhook_name`/`agent`/`signature_state` columns are NOT NULL,
  // which an unknown-slug hit cannot supply, and SQLite cannot relax a NOT
  // NULL constraint without rebuilding the table. Kept deliberately thin —
  // every row here is noise by definition, pruned as one global partition
  // rather than the per-webhook run/noise split `webhook_deliveries` needs.
  `
  CREATE TABLE IF NOT EXISTS webhook_hit_log (
    id           TEXT PRIMARY KEY,
    slug         TEXT NOT NULL,
    webhook_id   TEXT REFERENCES webhooks (id) ON DELETE SET NULL,
    webhook_name TEXT,
    reason       TEXT NOT NULL,
    received_at  INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_webhook_hit_log_received ON webhook_hit_log (received_at DESC);
  `,
  // Per-issue-type prompt template routing. Serialized as `JiraPromptTemplateMapEntry[]`,
  // parsed and validated as a whole by Zod. `'[]'` means falling back to the
  // webhook's top-level prompt_template.
  `
  ALTER TABLE webhooks ADD COLUMN prompt_template_map_json TEXT NOT NULL DEFAULT '[]';
  `,
  // Auto-select agent and model from Jira issue labels (e.g. agent:claude, model:sonnet).
  `
  ALTER TABLE webhooks ADD COLUMN auto_select_agent_model INTEGER NOT NULL DEFAULT 0;
  `,
  // PA-6, phase 1 (foundation): the planner — an LLM chat with tools that treat
  // existing PocketAgent sessions as sub-agents. This migration lays down only
  // the two tables phase 1 actually uses; `planner_chats` and
  // `planner_tool_approvals` (the chat/approval schema) land in the phases that
  // consume them, so no table sits empty and unread for a release or two.
  //
  // `planner_workspaces` are app-owned scratch/skills directories, NOT a
  // second copy of `workspaces`. A `workspaces` root is one of the user's real
  // code repositories — PocketAgent only ever reads it and checks containment,
  // never writes into it unasked. A planner workspace is the opposite: this
  // app creates it (see `planner/workspaces.ts`'s `ensureDefaultWorkspace`)
  // and the planner's own file/exec tools (a later phase) are allowed to
  // write and delete inside it freely, the same ownership `data/pocketagent.db`
  // already has. `is_default` marks the one seeded at first boot — seeding is
  // tracked by a `planner_default_workspace_seeded` settings flag rather than
  // "table is empty", so deliberately removing the default workspace later
  // does not resurrect it on the next restart, exactly like `workspaces_seeded`.
  //
  // `planner_models` is one row per model offered by the single configured
  // LLM provider (`planner_llm_base_url`/`planner_llm_api_key`, read/written
  // as bespoke `settings` keys below rather than through `SETTINGS_FIELDS` —
  // they are not `Config` fields seeded from `.env`, the same reasoning that
  // keeps `global_skip_permissions` out of that table). Multiple rows are
  // what a chat's model picker switches between; there is deliberately no
  // per-model endpoint or key, since the request was "one provider, several
  // models", not several providers.
  `
  CREATE TABLE IF NOT EXISTS planner_workspaces (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    path       TEXT NOT NULL UNIQUE,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS planner_models (
    id         TEXT PRIMARY KEY,
    model_id   TEXT NOT NULL,
    label      TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_planner_models_sort ON planner_models (sort_order);
  `,
  // PA-6, phase 2 (chat core): one row per planner chat.
  //
  // `workspace_id` is ON DELETE SET NULL with `workspace_name` copied at
  // creation — the same discipline `cron_runs.job_id`/`webhook_deliveries.webhook_id`
  // already apply: deleting a planner workspace must not erase the chats that
  // lived in it, only detach them. `PlannerChatService.workspacePathFor` falls
  // back to the default workspace's directory for an orphaned chat's
  // transcript, the same way an orphaned cron run still renders using its
  // copied `job_name`.
  //
  // `last_model_id` is null until the first turn picks one (or the chat is
  // created with an explicit model) — see `planner_last_model_id` in
  // `settings`, which this seeds new chats from and which this in turn
  // updates after every turn, so "remember the last selection" works both
  // globally (for a brand new chat) and per-chat (once one has a history of
  // its own to keep consistent).
  //
  // No `planner_messages` table: a chat's transcript is JSONL on disk under
  // its workspace (`<workspace path>/.transcripts/<chatId>.jsonl`), the same
  // "transcript lives on disk, the database only indexes it" split
  // `conversations/index.ts` already uses for Claude Code's own transcripts.
  `
  CREATE TABLE IF NOT EXISTS planner_chats (
    id               TEXT PRIMARY KEY,
    workspace_id     TEXT REFERENCES planner_workspaces (id) ON DELETE SET NULL,
    workspace_name   TEXT NOT NULL,
    title            TEXT,
    last_model_id    TEXT,
    created_at       INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_planner_chats_activity ON planner_chats (last_activity_at DESC);
  CREATE INDEX IF NOT EXISTS idx_planner_chats_workspace ON planner_chats (workspace_id, last_activity_at DESC);
  `,
  // PA-6, phase 4: remembered decisions for the planner's mutating-tool
  // approval gate — "remember for this workspace" or "remember globally",
  // per the reporter's answer to open question 2 (both scopes, offered as a
  // choice at approval time, uniformly for every mutating tool including
  // `exec_command`).
  //
  // This is new persistence this codebase has never had. Every existing
  // approval mechanism is coarser: the Claude Agent SDK's own
  // `allow_session` (`structured-session.ts`) lives only in-memory for the
  // life of one process, and cron/webhooks each have a single all-or-nothing
  // `skip_permissions` boolean — neither remembers a decision *per tool*.
  //
  // `workspace_id` is deliberately not a foreign key to `planner_workspaces`:
  // a remembered decision for a workspace that is later deleted should not
  // vanish along with it (the same row could apply again if a workspace with
  // the same id could ever come back — it can't, ids are random — so in
  // practice a dangling row is simply inert, never wrongly reapplied to a
  // different workspace). `scope = 'global'` rows always have `workspace_id
  // IS NULL`; enforced by the application, not by the schema, since SQLite
  // has no partial-CHECK short of a trigger and the write path is the single
  // place this row is ever created (`planner/approval.ts`).
  //
  // The unique index uses `COALESCE(workspace_id, '')`: SQLite treats NULL as
  // distinct from every other NULL in a unique index, which would otherwise
  // let two 'global' rows coexist for the same tool.
  `
  CREATE TABLE IF NOT EXISTS planner_tool_approvals (
    id           TEXT PRIMARY KEY,
    scope        TEXT NOT NULL CHECK (scope IN ('global', 'workspace')),
    workspace_id TEXT,
    tool_name    TEXT NOT NULL,
    decision     TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
    created_at   INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_planner_tool_approvals_unique
    ON planner_tool_approvals (scope, COALESCE(workspace_id, ''), tool_name);
  `,
  // PA-6 round 4 (reporter: "current multiple agents design is just name,
  // actual I need real multiple agents"): each agent gets its own default
  // model and its own tool subset, not just a name and a directory.
  //
  // `default_model_id` has no FK to `planner_models` — same reasoning
  // `planner_chats.last_model_id` already has none: a model can be removed
  // from the catalog independently, and a dangling id here just means
  // `PlannerChatService.create` falls back to the global last-used model
  // instead, never a broken reference.
  //
  // `planner_agent_disabled_tools` stores only what's *turned off* — the
  // catalog (`planner/tools.ts`) stays global and every tool defaults to
  // enabled for every agent, so adding a brand new tool to the catalog
  // automatically reaches every existing agent with no backfill, and an
  // agent created before this migration is unaffected until someone
  // explicitly restricts it. This is deliberately the opposite structure
  // from `planner_tool_approvals` (which records a *decision made*, worth
  // keeping even for a deleted workspace) — a disabled-tool row is pure
  // current configuration of an agent that, once gone, makes the row
  // meaningless, so `ON DELETE CASCADE` here is correct where
  // `planner_tool_approvals.workspace_id` deliberately has no FK at all.
  `
  ALTER TABLE planner_workspaces ADD COLUMN default_model_id TEXT;

  CREATE TABLE IF NOT EXISTS planner_agent_disabled_tools (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES planner_workspaces (id) ON DELETE CASCADE,
    tool_name    TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_planner_agent_disabled_tools_unique
    ON planner_agent_disabled_tools (workspace_id, tool_name);
  `,
  // PA-6 round 5 (reporter: "in global setting, add section called 'tools'
  // list global available tools, you can disable or enable globally"): a
  // second, coarser layer above `planner_agent_disabled_tools` — a tool
  // disabled here is off for *every* agent, full stop, regardless of that
  // agent's own per-tool setting. A separate table rather than reusing the
  // per-agent one with a nullable `workspace_id` (the way
  // `planner_tool_approvals.scope` does): there is no per-row scope
  // ambiguity to resolve here, so a flat table of tool names is simpler and
  // needs no `COALESCE`-based unique index. `tool_name` is the primary key
  // (no synthetic id) since there is at most one row per tool, globally.
  `
  CREATE TABLE IF NOT EXISTS planner_global_disabled_tools (
    tool_name  TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );
  `,
  // A one-shot continuation is still a real cron job — visible and durable
  // until it fires — but it resumes the refused conversation and removes its
  // own job row immediately after handing the run to the executor. This must
  // stay appended: existing databases have already recorded every migration
  // above it in `schema_version`.
  `
  ALTER TABLE cron_jobs ADD COLUMN resume_agent_session_id TEXT;
  ALTER TABLE cron_jobs ADD COLUMN delete_after_run INTEGER NOT NULL DEFAULT 0;
  `,
  // PA-10 (reporter: "Today, webhook can only select code agent, need add
  // 'pocket agent' agents in there too. The Jira tag should support pocket
  // agent too."): a webhook's `agent` may now name a Pocket Agent as
  // `pocket:<planner_workspace_id>` (see `POCKET_AGENT_ID_PREFIX`). No column
  // changes for that part — `webhooks.agent` is already TEXT and the whole
  // point of the namespaced-id design is that every existing row and reader
  // stays valid. What *is* new is where a pocket run's output lives.
  //
  // `webhook_deliveries.planner_chat_id` is the pocket equivalent of
  // `session_id`/`agent_session_id`: a pocket run creates no session, so
  // without it a delivery would have nothing to link to. Deliberately not a
  // foreign key, for exactly the reason `session_id` isn't one — a chat can be
  // deleted from the Pocket Agent UI long after the delivery, and a CASCADE
  // would quietly destroy history while a RESTRICT would make deleting a chat
  // fail. An orphaned id simply stops resolving, the same way a pruned
  // `session_id` does.
  //
  // `webhook_issue_sessions.planner_chat_id` is what makes `per-issue` mode
  // work for a Pocket Agent: that table is already the "which conversation
  // belongs to this issue" cache, and a pocket conversation is a chat rather
  // than a session. Still a cache — a pruned row means the next event on that
  // issue starts a fresh chat, exactly as it already means for a session.
  //
  // `planner_chats.skip_tool_approvals` records that a chat's mutating tool
  // calls are pre-approved because an unattended trigger created it with its
  // own skip-permissions decision already made. On the *chat* rather than
  // threaded through a turn because it has to survive an approval pause, a
  // restart, and a `per-issue` webhook reusing the chat for a later delivery.
  // `DEFAULT 0`, so every chat that already exists — and every chat a human
  // creates — is unaffected: there is no HTTP field that can set this.
  `
  ALTER TABLE webhook_deliveries ADD COLUMN planner_chat_id TEXT;
  ALTER TABLE webhook_issue_sessions ADD COLUMN planner_chat_id TEXT;
  ALTER TABLE planner_chats ADD COLUMN skip_tool_approvals INTEGER NOT NULL DEFAULT 0;
  `,
  // PA-11: the directory queue. A delivery that cannot start because another
  // agent is mid-turn in the same working tree waits here instead of running
  // concurrently (corrupting the tree) or being dropped.
  //
  // `queued_spec_json` freezes the *fully resolved* run — prompt included — at
  // delivery time. It has to: `store_payloads` may be false, so the payload
  // that produced this run may not exist to re-render from, and even when it
  // does, re-rendering later would re-decide the agent, model and branch from
  // data that has since changed. Nullable rather than NOT NULL because the
  // overwhelming majority of deliveries never queue, and SQLite cannot relax a
  // NOT NULL later without rebuilding the table.
  `
  ALTER TABLE webhook_deliveries ADD COLUMN queue_key TEXT;
  ALTER TABLE webhook_deliveries ADD COLUMN queued_at INTEGER;
  ALTER TABLE webhook_deliveries ADD COLUMN queued_spec_json TEXT;

  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_queued
    ON webhook_deliveries (queue_key, queued_at)
    WHERE status = 'queued';
  `,
  // PA-11: per-webhook directory policy, and the removal of `debounce_seconds`.
  //
  // `'queue'` is the backfilled default for *existing* webhooks as well as new
  // ones, which is a deliberate behaviour change approved on the ticket: the
  // previous behaviour for two deliveries racing into one directory was not a
  // considered `allow`, it was the absence of any check at all, and queueing
  // loses no work — unlike the same-webhook `skip` policy, it only delays.
  //
  // `debounce_seconds` is dropped rather than left dormant. It was stored,
  // editable and displayed, and it delayed nothing whatsoever: the timer map
  // that would have implemented it was only ever cleared, never populated. A
  // column that promises a behaviour the code does not have is worse than no
  // column, and the queue now covers the burst it was meant to smooth.
  `
  ALTER TABLE webhooks ADD COLUMN directory_policy TEXT NOT NULL DEFAULT 'queue';
  ALTER TABLE webhooks DROP COLUMN debounce_seconds;
  `,
  // PA-11: a human's own follow-up prompt, waiting for a working tree.
  //
  // Persisted rather than held in memory, unlike the dead debounce map it
  // replaces, and for the opposite reason: a debounce was a delay nobody had
  // been promised, whereas this is a message a person typed and pressed send
  // on. Losing it to a restart would be the one outcome this feature must never
  // produce, so the row outlives the process and is re-queued at boot.
  //
  // An attached image is deliberately *not* stored here. `ws/index.ts` has
  // already written it into the workspace and appended its path to `text`, so
  // the agent can still read it; keeping the base64 would put rows of several
  // megabytes into a database that otherwise holds only metadata.
  //
  // `session_id` is not a foreign key, for the same reason `cron_runs.session_id`
  // is not: `pruneOldSessions` and `SessionManager.forget` delete session rows,
  // and a CASCADE would silently discard a queued message while a RESTRICT
  // would make pruning fail.
  `
  CREATE TABLE IF NOT EXISTS session_prompt_queue (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    tree_root  TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_session_prompt_queue_tree
    ON session_prompt_queue (tree_root, created_at);
  CREATE INDEX IF NOT EXISTS idx_session_prompt_queue_session
    ON session_prompt_queue (session_id);
  `,
  // PA-26 (reporter: "If jira ticket changed tag for agent, webhook should
  // horner that"): which agent the conversation cached for an issue belongs to.
  //
  // `webhook_issue_sessions` answers "what conversation is this issue already
  // being handled in", and `per-issue` mode resumes it. It never recorded *who*
  // was handling it, so a `agent:<other>` label added to a ticket after the
  // first delivery resumed the previous agent's transcript with the new agent's
  // CLI — the label was honoured for the spec and then ignored for the
  // conversation, which is both the reported bug and a cross-agent transcript
  // resume that could not have worked.
  //
  // Nullable, and NULL deliberately means *unknown* rather than "no agent": a
  // row written before this column existed must keep continuing its
  // conversation, not be abandoned on the next delivery for a mismatch nobody
  // can prove. It is stamped on the next write either way.
  `
  ALTER TABLE webhook_issue_sessions ADD COLUMN agent TEXT;
  `,
  // PA-28: user-managed Claude Code provider variants, replacing the two
  // compiled-in ones that came from `POCKETAGENT_DEEPSEEK_*` /
  // `POCKETAGENT_OMNIROUTE_*` (PA-19).
  //
  // `id` is the full agent id (`custom-claude:<slug>-<hex>`), not a bare uuid,
  // because that string is what a session row, a cron job and a webhook all
  // store in their own `agent` column. Keying on the same value those rows
  // carry means a provider can be looked up straight from one of them with no
  // translation step to get wrong.
  //
  // `api_key_ciphertext` is AES-256-GCM, base64 of `iv || tag || ciphertext`
  // (`crypto/secret-box.ts`), and is the first encrypted-at-rest column in this
  // database. NOT NULL: a provider with no credential is an agent that greys
  // out and can do nothing, so there is no state worth representing. Deliberately
  // *no* `api_key` plaintext column ever existed, so there is no migration path
  // by which one could be left behind.
  //
  // `models_json` is a JSON array of model ids rather than a child table: it is
  // read and written whole, only ever by this one provider's own adapter, and a
  // table would add a join to produce a list nothing else joins against.
  //
  // `allow_unattended` defaults to 0 — see the "never unattended" invariant in
  // CLAUDE.md. It drives `AgentAdapter.requiresAttendedUse` directly, so the
  // existing route checks in `routes/shared.ts` need no branch for it.
  CUSTOM_CLAUDE_PROVIDERS_DDL,
  // PA-29: a memory system so a Pocket Agent's chats don't forget things
  // within/between conversations. `planner_memories` holds both tiers — a
  // 'short' row folded in automatically as the rolling window in
  // `eventsToLlmMessages` evicts old turns (`PlannerChatService`), and a
  // 'long' row a later consolidation pass (PA-29 phase 3, not this
  // migration's concern) writes directly — so `tier` is a plain CHECK'd
  // column rather than two tables.
  //
  // `workspace_id` is `ON DELETE CASCADE`, unlike `planner_chats.workspace_id`
  // (`SET NULL`) or `planner_agent_disabled_tools.workspace_id` (also
  // CASCADE) — worth spelling out which side of that split this falls on. A
  // memory exists to make *this agent* sharper; it has no meaning once the
  // agent it was recalled for is gone, and there is no orphan-browsing UI for
  // it the way a cron run or webhook delivery has for its own history. That
  // is the same "cache vs. history" line this codebase already draws between
  // `webhook_issue_sessions` (CASCADEs) and `webhook_deliveries` (SET NULL
  // with fields copied) — a memory row is the cache side of that line, not
  // the history side.
  //
  // `source_chat_id` is deliberately not a foreign key, for the same reason
  // `cron_runs.session_id` isn't one: a chat can be deleted long after a
  // memory folded out of it was written, and a CASCADE would delete memories
  // a still-live agent may depend on while a RESTRICT would block deleting
  // the chat. An orphaned id simply stops resolving to anything, same as a
  // pruned session id already does elsewhere.
  //
  // `importance` is a 1-5 integer the model (or the rolling-window fold's own
  // heuristic) assigns at write time; `score()` in `planner/memory.ts` is the
  // one function that turns `importance` and `last_accessed_at` into a
  // ranking number, used identically by eviction (phase 1) and search
  // relevance (also phase 1) — "one function, two call sites" per the
  // approved design, so the two can never silently diverge on what "worth
  // keeping" means.
  //
  // The FTS5 virtual table mirrors `planner_memories` by rowid
  // (`content='planner_memories', content_rowid='rowid'`) rather than storing
  // its own copy of the text, and the three triggers below are the standard
  // idiom for keeping an external-content FTS5 index in sync with inserts,
  // deletes, and updates to the table it shadows — nothing here is
  // PocketAgent-specific. `better-sqlite3`'s bundled SQLite build includes
  // FTS5 (verified empirically: no separate extension load is needed), so no
  // new dependency was required to add this.
  //
  // `planner_workspaces.last_consolidated_at` and `.memory_enabled` are added
  // here rather than in a later migration even though nothing yet writes the
  // former: PA-29 phase 3 (consolidation) and phase 4 (settings UI) are
  // follow-up work that read these same columns, and splitting one
  // conceptual "add the memory feature's schema" change across two
  // migrations just for that would make the history harder to read, not
  // safer. `memory_enabled` defaults to 1 (on) so every existing agent gets
  // the feature the moment this migration runs, matching this codebase's
  // general "additive column, opt-out not opt-in" default for a feature with
  // no safety reason to start disabled.
  //
  // `planner_chats.memory_folded_turns` is what keeps the rolling-window
  // fold in `PlannerChatService` idempotent. A chat's transcript file is
  // append-only and re-read in full on every turn, so without a persisted
  // "how much of the oldest history is already folded" marker, every turn
  // past the window would re-summarize and re-save the same growing prefix
  // of old turns into a fresh memory row — this counter is what lets a turn
  // fold only the span that just fell out of the window since the *last*
  // turn. Not part of the `PlannerChat` protocol type: it is a pure
  // implementation detail of the fold, not something any client reads.
  `
  CREATE TABLE IF NOT EXISTS planner_memories (
    id               TEXT PRIMARY KEY,
    workspace_id     TEXT NOT NULL REFERENCES planner_workspaces (id) ON DELETE CASCADE,
    tier             TEXT NOT NULL CHECK (tier IN ('short', 'long')),
    content          TEXT NOT NULL,
    importance       INTEGER NOT NULL DEFAULT 3,
    source_chat_id   TEXT,
    created_at       INTEGER NOT NULL,
    last_accessed_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_planner_memories_workspace ON planner_memories (workspace_id, tier);

  CREATE VIRTUAL TABLE IF NOT EXISTS planner_memories_fts USING fts5(
    content, content='planner_memories', content_rowid='rowid'
  );

  CREATE TRIGGER IF NOT EXISTS planner_memories_ai AFTER INSERT ON planner_memories BEGIN
    INSERT INTO planner_memories_fts (rowid, content) VALUES (new.rowid, new.content);
  END;
  CREATE TRIGGER IF NOT EXISTS planner_memories_ad AFTER DELETE ON planner_memories BEGIN
    INSERT INTO planner_memories_fts (planner_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  END;
  CREATE TRIGGER IF NOT EXISTS planner_memories_au AFTER UPDATE ON planner_memories BEGIN
    INSERT INTO planner_memories_fts (planner_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    INSERT INTO planner_memories_fts (rowid, content) VALUES (new.rowid, new.content);
  END;

  ALTER TABLE planner_workspaces ADD COLUMN last_consolidated_at INTEGER;
  ALTER TABLE planner_workspaces ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE planner_chats ADD COLUMN memory_folded_turns INTEGER NOT NULL DEFAULT 0;
  `,
  // PA-29 (reporter: "Go ahead do it. Embedding need own setting with url,
  // api key, model (in case I deploy service on other place)"): semantic
  // ranking on top of the lexical (FTS5) ranking the previous migration
  // already added — a memory's embedding, computed at write time against
  // whichever embedding provider is configured then.
  //
  // `embedding_model` is what makes this safe to add without a backfill:
  // a memory's vector is only meaningful compared against another vector
  // from the *same* embedding model (different models place semantically
  // identical text at unrelated points in unrelated vector spaces, so a
  // cosine similarity between two vectors from different models is not
  // merely noisy, it is meaningless). Recording provenance per-row, rather
  // than assuming "whatever is configured now", is what lets
  // `PlannerMemoryService.search` skip (fall back to lexical-only ranking
  // for) any row whose `embedding_model` doesn't match the one configured
  // right now — a row saved before embeddings were configured, or under a
  // since-changed provider, degrades gracefully instead of corrupting the
  // ranking silently.
  //
  // Both columns are nullable with no default beyond SQLite's own implicit
  // `NULL`: `embedding` stays `NULL` for every row until this feature is
  // configured and used, and stays `NULL` forever for a row saved while it
  // was unconfigured — that row simply never participates in the semantic
  // half of ranking, the same "an unconfigured feature is a common, expected
  // steady state, never an error" posture the chat LLM endpoint itself
  // already has elsewhere in this file.
  //
  // The vector itself is a packed `Float32Array` `BLOB` (`encodeEmbedding`/
  // `decodeEmbedding` in `planner/store.ts`), not a JSON array of floats —
  // see those functions' own doc comments for why.
  `
  ALTER TABLE planner_memories ADD COLUMN embedding BLOB;
  ALTER TABLE planner_memories ADD COLUMN embedding_model TEXT;
  `,
  // PA-37: MCP registries — see `MCP_REGISTRIES_DDL`'s own doc comment for why
  // the DDL lives in a named constant rather than inline here.
  MCP_REGISTRIES_DDL,
  // PA-38: skills. A skill is a directory containing a `SKILL.md` (YAML
  // frontmatter plus a Markdown body) that `use_skill` loads verbatim into
  // the conversation — inert content, not a capability, so there is no
  // approval mechanism of its own; the model then acts using its existing,
  // already-gated tools. There is deliberately no `planner_skills` content
  // table: the filesystem is the source of truth (a global root scanned by
  // `SkillRegistryService`, plus each planner workspace's own `.skills/`
  // directory), and these two tables store only *enablement decisions* — the
  // exact split `planner_global_disabled_tools`/`planner_agent_disabled_tools`
  // already draw for the native tool catalog, one layer up.
  //
  // `skill_id` is namespaced (`global:<slug>` or `<workspaceId>:<slug>`,
  // never a bare slug) in both tables, because a global skill and a
  // per-workspace skill are allowed to reuse the same slug (they are
  // authored independently, often by copying an example) — a bare slug would
  // let disabling one silently disable the other. `planner_global_disabled_skills`
  // is a flat table keyed on the namespaced id alone (no synthetic id column,
  // same reasoning `planner_global_disabled_tools` gives: there is at most one
  // row per skill, globally, and no per-row scope ambiguity to resolve).
  // `planner_agent_disabled_skills` mirrors `planner_agent_disabled_tools`
  // exactly, including `ON DELETE CASCADE` on `workspace_id` (this row is
  // pure current configuration of an agent that, once gone, makes the row
  // meaningless) and the same `(workspace_id, skill_id)` unique index.
  `
  CREATE TABLE IF NOT EXISTS planner_global_disabled_skills (
    skill_id   TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS planner_agent_disabled_skills (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES planner_workspaces (id) ON DELETE CASCADE,
    skill_id     TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_planner_agent_disabled_skills_unique
    ON planner_agent_disabled_skills (workspace_id, skill_id);
  `,
  // PA-37 follow-up (reporter: "Let's not list the mcp tool as separate
  // tools to allow/disallow. Let's just enable/disable mcp as whole for
  // global or each agent."): a per-agent MCP on/off switch, the same shape
  // as `memory_enabled` one layer above — defaults to 1 (on) so every
  // existing agent is unaffected until someone explicitly turns it off, the
  // same "adding a feature must not silently restrict what already worked"
  // discipline every other per-agent toggle in this table follows. The
  // global half of the switch is a plain `settings` row
  // (`PLANNER_MCP_ENABLED_KEY`, `planner/store.ts`), not a column here — it
  // has no per-agent identity to be scoped by, the same reasoning
  // `planner_global_disabled_tools` being a separate flat table already
  // documents.
  `
  ALTER TABLE planner_workspaces ADD COLUMN mcp_enabled INTEGER NOT NULL DEFAULT 1;
  `,
  // PA-37 follow-up round two (reporter: "In additional to enable/disable
  // for mcp all. Need add individual enable/disable. For example, we can
  // globally disable bamboo mcp but allow Jira mcp. Same concept for per
  // agent base - enable/disable all AND separate enable/disable for each
  // mcp"): a third layer, at *registry* granularity — deliberately not tool
  // granularity again (that was the first cut, reverted by this same
  // ticket's earlier follow-up). The global half of this layer is not a new
  // table at all: `mcp_registries.enabled` already is a per-registry global
  // switch (it existed from the first version, for the connect/cache gate —
  // it turns out to be exactly the "disable Bamboo globally" control too).
  // What's missing is the per-*agent* half, so `planner_agent_disabled_mcp_registries`
  // mirrors `planner_agent_disabled_tools`/`planner_agent_disabled_skills`
  // exactly, one layer to the left (rows name a whole registry, not a tool
  // or skill within one) — including the same deny-list-defaults-to-enabled
  // convention. Unlike those two tables, `registry_id` is also a real
  // foreign key with `ON DELETE CASCADE`: a tool or skill name is just a
  // string with no row of its own to cascade from, but a registry is a real
  // row here, so deleting it can clean up its per-agent rows the ordinary
  // relational way instead of needing `McpRegistryService`'s own manual
  // sweep (which still exists for `planner_tool_approvals`, an unrelated
  // table with no such foreign key to lean on).
  `
  CREATE TABLE IF NOT EXISTS planner_agent_disabled_mcp_registries (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES planner_workspaces (id) ON DELETE CASCADE,
    registry_id  TEXT NOT NULL REFERENCES mcp_registries (id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_planner_agent_disabled_mcp_registries_unique
    ON planner_agent_disabled_mcp_registries (workspace_id, registry_id);
  `,
  // PA-39: let a single delivery bypass the directory queue by carrying the
  // bare Jira label `skip-queue`, without changing the webhook's own
  // `directory_policy` for every other delivery.
  //
  // `skip_queue_label_enabled` defaults to 0, like every other override of a
  // safety default in this file — a label anyone with Jira comment access
  // (or, on a Service Desk project, an anonymous customer) can attach must
  // not silently change delivery behaviour until an operator opts a specific
  // webhook in.
  //
  // `queue_skipped_by_label` is the delivery-side disclosure: 1 only when the
  // label is the reason a delivery ran ahead of a busy directory, so history
  // can answer "why did this jump the queue" from the row alone, the same
  // way `skip_permissions_enabled` already answers "did this run unattended".
  `
  ALTER TABLE webhooks ADD COLUMN skip_queue_label_enabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE webhook_deliveries ADD COLUMN queue_skipped_by_label INTEGER NOT NULL DEFAULT 0;
  `,
  // The Jira display name this webhook's own comments are posted under, so
  // `assembleCommentThread` (webhook-template.ts) can tell the agent's own
  // past comments from a human's when it assembles `{{comment.body}}` into
  // one thread. Blank means "unknown" — the safe default, since nothing
  // gets trimmed rather than guessing wrong. Jira-only, like
  // `skip_queue_label_enabled`: ignored for a `type: 'bamboo'` webhook
  // regardless of what is stored here.
  `
  ALTER TABLE webhooks ADD COLUMN agent_identity TEXT NOT NULL DEFAULT '';
  `,
  // PA-45 (reporter: "add agent identity box ... generate default for me,
  // add agent capability kind of thing ... so main agent can use agent to
  // agent call or correct subagent invoke"): free-text persona/capability
  // text for one agent, injected as a system message ahead of the
  // conversation (`PlannerChatService.driveLoop`, via
  // `buildPersonaSystemMessage`). Nullable with no `DEFAULT`, unlike
  // `memory_enabled`/`mcp_enabled` above: this is prose an operator writes,
  // not an on/off switch, and it is never auto-populated even for a
  // *newly* created agent — seeding it would mean every agent silently
  // starts sending extra context to the LLM with no explicit action taken.
  // The "generate default for me" half of the request is
  // `DEFAULT_PLANNER_IDENTITY_PROMPT` (protocol package), shown only as the
  // editor's placeholder text, never persisted until an operator actually
  // types something. The "me" (name/email/Jira username) and "tools"
  // (environment: ssh keys, URLs, which env var means what) instructions
  // the same request asked for are global rather than per-agent — nothing
  // about either changes per agent — so they are plain `settings` rows
  // (`PLANNER_ME_INSTRUCTION_KEY`/`PLANNER_TOOLS_INSTRUCTION_KEY`,
  // `planner/store.ts`), not columns here.
  `
  ALTER TABLE planner_workspaces ADD COLUMN identity_prompt TEXT;
  `,
  // PA-50: the outcome of the Settings "Coding Agents" section's explicit
  // "Refresh" action, distinct from `updated_at` above — that column also
  // moves every time a *live* session merely reports what it happened to run
  // with, so it cannot answer "did the last explicit refresh I asked for
  // actually work". `last_refresh_at` stays null forever for an agent nobody
  // has ever clicked Refresh for, same "explicit action, not a default"
  // discipline `workspaces`/`legacy_claude_providers_migrated` use elsewhere.
  `
  ALTER TABLE agent_defaults ADD COLUMN last_refresh_at INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_refresh_ok INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_refresh_error TEXT;
  `,
  // PA-53: Telegram as a second conversational surface for Pocket Agent. See
  // `TELEGRAM_DDL`'s own doc comment for the table shapes and FK reasoning.
  TELEGRAM_DDL,
  // A registry's own one- or two-sentence "what this server is for" —
  // user-authored, since an empirical check found the MCP protocol's own
  // optional `InitializeResult.instructions` field unset on every registry
  // actually configured here (see `McpRegistrySummary.description`'s own
  // doc comment). Surfaced by `list_mcp_tools`'s no-argument "registry
  // directory" tier so an agent can tell which registry is relevant before
  // paying to load any of its tool schemas, the same role a Skill's own
  // `description` plays for `use_skill`.
  `
  ALTER TABLE mcp_registries ADD COLUMN description TEXT;
  `,
  // The MCP `initialize` response's own optional `instructions` field, as
  // last reported by a successful connect/test/refresh — captured
  // opportunistically once a real server was observed setting one (arr-mcp,
  // after the empirical check behind `description` above found nothing did).
  // Refreshed by `recordSuccess` the same way `tool_count`/`last_connected_at`
  // already are; never written by create/update, and never auto-copied into
  // the user-authored `description` column.
  `
  ALTER TABLE mcp_registries ADD COLUMN reported_instructions TEXT;
  `,
  // PA-75: provenance for planner-spawned subagents. Links a coding-agent
  // session or child Pocket Agent chat back to the Pocket Agent chat that created
  // it via `start_subagent_session`. ON DELETE SET NULL keeps the session row when
  // the planner chat is deleted, reverting it to an ordinary chat in its
  // project folder or Pocket Agent.
  `
  ALTER TABLE sessions ADD COLUMN planner_chat_id TEXT REFERENCES planner_chats(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS idx_sessions_planner_chat_id ON sessions (planner_chat_id);
  ALTER TABLE planner_chats ADD COLUMN parent_chat_id TEXT REFERENCES planner_chats(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS idx_planner_chats_parent ON planner_chats (parent_chat_id);
  `,
  // PA-63: hub credentials. See `HubCredentialRow`'s doc comment for why this
  // table holds a digest rather than a secret-box ciphertext, and why it has no
  // `expires_at`.
  //
  // `token_sha256` is UNIQUE because it is the lookup key on every
  // bearer-authenticated request: one indexed equality per request is what lets
  // revocation be a plain row delete that takes effect on the very next request
  // with no cache to invalidate. The uniqueness constraint itself is belt and
  // braces — a collision would mean a sha256 preimage — but it also makes an
  // accidental double-insert of one token impossible to miss.
  `
  CREATE TABLE IF NOT EXISTS hub_credentials (
    id           TEXT PRIMARY KEY,
    label        TEXT NOT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_seen_ip TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_hub_credentials_created_at ON hub_credentials (created_at);
  `,
  // PA-68: on-demand agent installation. Six columns, two groups, and they are
  // separate for the same reason `last_refresh_*` is separate from
  // `updated_at`: each answers a different question and one must not overwrite
  // the other's answer.
  //
  // `last_auth_*` caches the sign-in probe, because it cannot run on
  // `GET /api/agents` — that route recomputes `available` synchronously per
  // request and six components fetch it on mount, so probing inline would
  // spawn N CLIs per page load. Null means "never probed", which
  // `deriveSetupState` renders as `unknown` rather than guessing.
  //
  // `last_install_*` records the outcome of an install so "install failure
  // surfaces the real error" survives a page reload. The install *log* is
  // deliberately not stored anywhere — it is process output, which this app
  // never persists — so this is the error string only.
  `
  ALTER TABLE agent_defaults ADD COLUMN last_auth_at INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_auth_state TEXT;
  ALTER TABLE agent_defaults ADD COLUMN last_auth_detail TEXT;
  ALTER TABLE agent_defaults ADD COLUMN last_install_at INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_install_ok INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_install_error TEXT;
  `,

  // PA-90: Agent version and update tracking.
  //
  // `last_version` records the installed CLI version probed via `<bin> --version`.
  // `last_version_at` is the probe timestamp.
  // `last_latest_version` is the newest available upstream/catalog version.
  // `last_has_update` is 1 if an update is available, 0 if up to date, null if unknown.
  `
  ALTER TABLE agent_defaults ADD COLUMN last_version TEXT;
  ALTER TABLE agent_defaults ADD COLUMN last_version_at INTEGER;
  ALTER TABLE agent_defaults ADD COLUMN last_latest_version TEXT;
  ALTER TABLE agent_defaults ADD COLUMN last_has_update INTEGER;
  `,

  // PA-96: which live-stream implementation a Pocket Agent uses. `pipeline`
  // for every existing agent — the live-stt path they already had — so
  // upgrading changes nothing until an operator picks Gemini Live for one.
  // Repaired by a `PRAGMA table_info` probe in `openDatabase` too, the same
  // positional-migration hazard every block below this array records.
  `
  ALTER TABLE planner_workspaces ADD COLUMN live_provider TEXT NOT NULL DEFAULT 'pipeline';
  `,

  // PA-106: provenance for planner chats spawned by scheduled jobs. Links a
  // Pocket Agent chat back to the cron job that created it.
  `
  ALTER TABLE planner_chats ADD COLUMN cron_job_id TEXT REFERENCES cron_jobs(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS idx_planner_chats_cron ON planner_chats (cron_job_id);
  `,

  // PA-106: retention/expiration policy for cron jobs and their runs/sessions.
  `
  ALTER TABLE cron_jobs ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 10;
  `,

  // PA-113: reasoning effort and thinking support for planner chats, models, and custom Claude providers.
  `
  ALTER TABLE planner_chats ADD COLUMN last_effort TEXT;
  ALTER TABLE planner_chats ADD COLUMN thinking_enabled INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE planner_models ADD COLUMN supports_effort INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE planner_models ADD COLUMN default_effort TEXT;
  ALTER TABLE custom_claude_providers ADD COLUMN supports_effort INTEGER NOT NULL DEFAULT 1;
  `,

  // PA-118: MCP client tokens and MCP provenance. See `MCP_SERVER_DDL`.
  MCP_SERVER_DDL,

  // PA-118: the protocol era each MCP registry's server speaks, cached so the
  // Pocket Agent's client (one connection per tool call) does not probe
  // `server/discover` before every call — the spec's own "clients SHOULD cache
  // the era per server". `protocol_discover_json` is the server's
  // `DiscoverResult`, which is what lets a cached modern verdict be adopted
  // with zero round trips. All four are a cache: NULL means "probe next time".
  `
  ALTER TABLE mcp_registries ADD COLUMN protocol_era TEXT;
  ALTER TABLE mcp_registries ADD COLUMN protocol_version TEXT;
  ALTER TABLE mcp_registries ADD COLUMN protocol_discover_json TEXT;
  ALTER TABLE mcp_registries ADD COLUMN protocol_checked_at INTEGER;
  `,

  // PA-121: each planner model's context window and output limit, in tokens.
  // NULL means "not set": the loop falls back to a table of known model
  // families, then to 128k / 16k (see `planner/context-budget.ts`).
  `
  ALTER TABLE planner_models ADD COLUMN context_window INTEGER;
  ALTER TABLE planner_models ADD COLUMN max_output_tokens INTEGER;
  `,

  // PA-122: whether a planner model's requests carry Anthropic
  // `cache_control` breakpoints. NULL = auto (on for Claude models), see
  // `planner/prompt-cache.ts`.
  `
  ALTER TABLE planner_models ADD COLUMN prompt_caching INTEGER;
  `,

  // PA-122: a planner model's price, USD per million tokens, for
  // `turn_complete.costUsd`. NULL = not set (see `planner/cost.ts`).
  `
  ALTER TABLE planner_models ADD COLUMN price_input REAL;
  ALTER TABLE planner_models ADD COLUMN price_output REAL;
  ALTER TABLE planner_models ADD COLUMN price_cache_read REAL;
  ALTER TABLE planner_models ADD COLUMN price_cache_write REAL;
  `,

  // PA-122: whether a planner model reads images. NULL = auto (yes, unless
  // the id is a known text-only model — `plannerModelSupportsImages`).
  `
  ALTER TABLE planner_models ADD COLUMN supports_images INTEGER;
  `,

  // PA-122: messages a person sent to a Pocket Agent chat while it was busy,
  // waiting to be delivered (after the current tool batch, or as the next
  // turn). Persisted rather than held in memory because a queued human
  // prompt must never be lost, a forced restart included — the same rule
  // `session_prompt_queue` follows. `content` is the final prompt text;
  // `image_json` a `PromptImage`. Rows are deleted as each is written into
  // the transcript, and go with their chat.
  `
  CREATE TABLE IF NOT EXISTS planner_prompt_queue (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES planner_chats (id) ON DELETE CASCADE,
    content     TEXT NOT NULL,
    image_json  TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_planner_prompt_queue_chat ON planner_prompt_queue (chat_id, created_at);
  `,

  // PA-125: a delivery a human re-ran from the history panel points back at
  // the one it retried. A plain id rather than a foreign key, for the same
  // reason `session_id` is not one: pruning deletes delivery rows, and a
  // retry's history must outlive the row it retried.
  `
  ALTER TABLE webhook_deliveries ADD COLUMN retry_of TEXT;
  `,

  // PA-136: a queued Pocket Agent message's files, as `PromptAttachment[]`
  // JSON. Metadata only — the files themselves have already landed in the
  // workspace by the time the row is written.
  `
  ALTER TABLE planner_prompt_queue ADD COLUMN attachments_json TEXT;
  `,

  // PA-137: whether a planner model reads a PDF sent as a `file` part.
  // NULL = off: most OpenAI-compatible servers reject the part.
  `
  ALTER TABLE planner_models ADD COLUMN supports_pdf INTEGER;
  `,

  // PA-137: every directory a coding-agent prompt has landed a file in, for
  // the retention sweep (`attachments/retention.ts`). Session rows are
  // pruned, so their cwds alone would forget where old files are.
  `
  CREATE TABLE IF NOT EXISTS attachment_roots (
    root            TEXT PRIMARY KEY,
    last_landed_at  INTEGER NOT NULL
  );
  `,

  // PA-142: Document workspaces (`doc_workspaces`), derived text store metadata
  // (`doc_files`), and attached workspace link on `planner_chats`.
  `
  ${DOC_WORKSPACES_DDL}
  ALTER TABLE planner_chats ADD COLUMN doc_workspace_id TEXT REFERENCES doc_workspaces(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS idx_planner_chats_doc_workspace ON planner_chats (doc_workspace_id);
  `,

  // PA-148: Multiple Pocket Agent LLM providers (`planner_providers`) and
  // per-provider model catalog (`planner_models.provider_id`).
  PLANNER_PROVIDERS_DDL,

  // PA-165: read marks for the chat status dot.
  CHAT_READ_MARKS_DDL,

  // PA-170: per-webhook automatic project/plan routing policy (`auto_route`,
  // defaulting to `'off'` for existing webhooks so upgrading changes no
  // behaviour) and the cached route detection table (`webhook_route_cache`).
  `
  ALTER TABLE webhooks ADD COLUMN auto_route TEXT NOT NULL DEFAULT 'off';
  ${WEBHOOK_ROUTE_CACHE_DDL}
  `,

  // A Pocket Agent's own starter chips (`PlannerStarterPrompt[]` JSON).
  // NULL = use the global list in `settings(planner_starter_prompts)`, so
  // upgrading changes no agent.
  `
  ALTER TABLE planner_workspaces ADD COLUMN starter_prompts_json TEXT;
  `,

  // PA-171: webhook routing to another agent server through the Hub.
  // Every column is nullable and NULL means "this server" (or, for
  // `minted_by_hub_id`, "not minted by a Hub"), so upgrading changes nothing
  // about an existing webhook, delivery, per-issue conversation or token.
  PA171_REMOTE_WEBHOOK_COLUMNS.map((c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.column} TEXT;`).join('\n'),

  // PA-197: cross-webhook echo detection looks up open and recently settled
  // deliveries by `issue_key` across *every* webhook on this server, where the
  // existing `(webhook_id, issue_key, received_at DESC)` index cannot lead.
  `
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_subject
    ON webhook_deliveries (issue_key, status, finished_at DESC);
  `,
  // PA-188 (Notes 1): distinguish Obsidian-style Notes vaults (`kind = 'notes'`)
  // from regular document workspaces (`kind = 'documents'`) without introducing
  // a separate workspace table.
  `
  ALTER TABLE doc_workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'documents';
  `,

  // PA-190 (Notes 3): per-vault git sync settings, status, and conflict snapshot.
  NOTE_VAULT_SYNC_DDL,

  // PA-193 (Notes 6): per-vault content-addressed link and tag index tables.
  NOTE_LINK_INDEX_DDL,

  // PA-193 review fix: index normalized target name key on `note_links` so file
  // creations/renames only re-resolve links matching the affected basename/aliases.
  `
  ALTER TABLE note_links ADD COLUMN target_key TEXT NOT NULL DEFAULT '';
  CREATE INDEX IF NOT EXISTS idx_note_links_ws_target_key
    ON note_links (workspace_id, target_key);
  `,

  // PA-195 (Notes 8): quick-capture idempotency ledger & lossless daily-note merge chain.
  NOTE_CAPTURES_DDL,

  // Raise default per-session replay buffer from 2 MiB to 16 MiB for existing
  // databases that never customized `output_buffer_bytes` away from the old
  // seeded default. Custom values are left untouched.
  `
  UPDATE settings
     SET value = '16777216'
   WHERE key = 'output_buffer_bytes'
     AND value = '2097152';
  `,

  // PA-199: durable turns, persistent mailbox/timers/watches, and session
  // restoration columns (re-activation reuses `sessions.id` in place).
  `
  ${DURABLE_TURNS_DDL}
  ALTER TABLE sessions ADD COLUMN model TEXT;
  ALTER TABLE sessions ADD COLUMN effort TEXT;
  ALTER TABLE sessions ADD COLUMN effort_set INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN mode TEXT;
  ALTER TABLE sessions ADD COLUMN explicit_skip_permissions INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN attach_fleet_mcp INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE session_prompt_queue ADD COLUMN failed_reason TEXT;
  `,
  // PA-198: single-ticket review-loop orchestration ledger and per-webhook config.
  `
  ${REVIEW_LOOPS_DDL}
  ALTER TABLE webhooks ADD COLUMN review_loop_json TEXT;
  `,
  // PA-200: epic orchestration ledger and per-webhook mode config.
  `
  ${EPIC_ORCHESTRATIONS_DDL}
  ALTER TABLE webhooks ADD COLUMN epic_orchestration_json TEXT;
  `,
  // PA-203 (Notes v2 Foundation): derived per-vault task index tables.
  NOTE_TASK_INDEX_DDL,
  // PA-215: Page Watch extension tokens, watch metadata, and seen-question digests.
  `
  ${PAGE_WATCH_DDL}
  `,
  // Pinned left-tree items & tabs (sessions, conversations, planner chats, note vaults, notes).
  `
  ${PINNED_ITEMS_DDL}
  `,
  // Starred notes per vault (rendered in a virtual Starred directory without removing from actual tree).
  `
  ${STARRED_NOTES_DDL}
  `,
  // PA-225: WebAuthn passkeys (public keys + counter + transports + label).
  `
  ${AUTH_PASSKEYS_DDL}
  `,
  // PA-231: per-(agent, cwd) cache of last-known slash-command lists.
  `
  ${AGENT_COMMANDS_CACHE_DDL}
  `,
  // PA-242: server-side human-submitted prompt history for recall and inline autocomplete.
  `
  ${PROMPT_HISTORY_DDL}
  `,
  // PA-246: autocomplete daily metrics counters and bounded event log ring buffer.
  `
  ${AUTOCOMPLETE_METRICS_DDL}
  ${AUTOCOMPLETE_EVENTS_DDL}
  `,
  // PA-259: agent build watch CI server connections and watched pushes.
  `
  ${CI_CONNECTIONS_DDL}
  ${CI_WATCHES_DDL}
  `,
  // Frontend crash & unhandled error log ring buffer.
  `
  ${CLIENT_ERRORS_DDL}
  `,
  // PA-281 (Notes Annotations 1/5): derived per-vault annotation index tables.
  NOTE_ANNOTATION_INDEX_DDL,
  // PA-289: per-session holder process id (null = direct, non-null = held by pa-holder).
  `
  ALTER TABLE sessions ADD COLUMN holder_process_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_sessions_holder_process_id ON sessions (holder_process_id);
  `,
  // PA-290: Claude session holder reattach state and hashed per-session MCP tokens.
  `
  ${PA290_SESSION_COLUMNS.map((c) => `${c.ddl};`).join('\n  ')}
  ${SESSION_MCP_TOKENS_DDL}
  `,
  // PA-291: Shared-daemon holder state (`opencode serve`, `codex app-server`).
  HOLDER_SHARED_SERVERS_DDL,
  // PA-301: Opt-in CI webhook push-session routing config, delivery audit columns, and human-prompt timestamp.
  `
  ALTER TABLE webhooks ADD COLUMN push_session_routing_json TEXT;
  ALTER TABLE webhook_deliveries ADD COLUMN routed_to_pushing_session INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE webhook_deliveries ADD COLUMN push_watch_id TEXT;
  ALTER TABLE webhook_deliveries ADD COLUMN push_routing_fallback_reason TEXT;
  ALTER TABLE sessions ADD COLUMN last_human_prompt_at INTEGER;
  CREATE INDEX IF NOT EXISTS idx_ci_watches_sha ON ci_watches (sha, pushed_at DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_push_routing
    ON webhook_deliveries (webhook_id, session_id, routed_to_pushing_session, received_at DESC);
  `,
  // PA-308: Autocomplete token usage, warmup counter, and nullable event token columns.
  `
  ALTER TABLE autocomplete_metrics ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_metrics ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_metrics ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_metrics ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_metrics ADD COLUMN usage_requests INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_metrics ADD COLUMN req_warmup INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE autocomplete_events ADD COLUMN prompt_tokens INTEGER;
  ALTER TABLE autocomplete_events ADD COLUMN completion_tokens INTEGER;
  ALTER TABLE autocomplete_events ADD COLUMN cache_read_tokens INTEGER;
  `,
  // PA-321 (Epic PA-320): Derived FTS5 chat transcript search index tables.
  TRANSCRIPT_SEARCH_DDL,
  // PA-328: Allow scheduled Pocket Agent cron jobs to attach directly to a
  // Notes vault / document workspace (`doc_workspaces.id`). Deliberately not
  // `ON DELETE SET NULL`: deleting a vault must leave `doc_workspace_id` in
  // place so future runs fail cleanly with a descriptive `last_error` instead
  // of silently detaching into an unattached Pocket Agent run.
  `
  ALTER TABLE cron_jobs ADD COLUMN doc_workspace_id TEXT NULL;
  `,
  // PA-329 (Notes Knowledge Studio, Phase 3): Derived wiki & learning
  // frontmatter index (`note_knowledge_meta`), strictly rebuildable from disk.
  NOTE_KNOWLEDGE_META_DDL,
  // PA-331 (Notes Knowledge Studio, Phase 5): Derived feed scout deduplication
  // ledger (`note_feed_seen`), bounded to 90 days / 5,000 rows per vault.
  NOTE_FEED_SEEN_DDL,
  // PA-337: Registered native iOS/iPadOS APNs device tokens.
  `
  ${NATIVE_PUSH_DEVICES_DDL}
  `,
  // PA-338: Registered native iOS/iPadOS Live Activity APNs push-to-update tokens.
  `
  ${NATIVE_LIVE_ACTIVITY_TOKENS_DDL}
  `,
  // PA-337: Persistent opaque server identifier for native APNs push routing.
  `
  ${NATIVE_PUSH_META_DDL}
  `,
  // PA-340 (Knowledge Import, Phase 1): Encrypted per-source feed bearer auth.
  NOTE_FEED_SOURCE_SECRETS_DDL,
  // PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue, dedup ledger, and sync cursors.
  NOTE_IMPORT_QUEUE_DDL,
  // PA-342 (Knowledge Import, Phase 3): Derived GitHub repository metadata cache.
  NOTE_GITHUB_REPO_CACHE_DDL,
  // PA-342 (Knowledge Import, Phase 3 rework): Persistent job status ledger for restart visibility.
  NOTE_IMPORT_JOBS_DDL,
];

/**
 * Key in `settings` for the server-wide "skip all approvals" switch.
 *
 * Persisted rather than left as a pure env var so a runtime toggle (see
 * `PATCH /api/settings`) survives a restart without an operator having to edit
 * `.env`, and so a later restart with a *different* `POCKETAGENT_GLOBAL_SKIP_PERMISSIONS`
 * does not silently fight whatever was last chosen at runtime — the same "config
 * only seeds, the database wins after that" rule `workspaces` already uses.
 */
export const GLOBAL_SKIP_PERMISSIONS_KEY = 'global_skip_permissions';

/**
 * Key in `settings` recording that the one-time import of the PA-19 env-var
 * provider variants into `custom_claude_providers` has already happened.
 *
 * A flag rather than "the table is empty", the same discipline
 * `workspaces_seeded` and the planner's own seed flag use: an operator who
 * migrates and then *deletes* the imported provider must not have it silently
 * resurrected on the next boot just because `POCKETAGENT_DEEPSEEK_API_KEY` is
 * still sitting in their `.env`.
 */
export const LEGACY_CLAUDE_PROVIDERS_MIGRATED_KEY = 'legacy_claude_providers_migrated';

/**
 * PA-148: key in `settings` recording that the legacy `planner_llm_api_key`
 * setting has been encrypted into the Default provider's `secret_ciphertext`
 * and removed from `settings`. Deferred when `POCKETAGENT_SETTINGS_ENC_KEY` is
 * unset, following PA-28's deferral rule.
 */
export const PLANNER_PROVIDERS_KEY_MIGRATED_KEY = 'planner_providers_key_migrated';

export function readSetting(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function writeSetting(db: Db, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/**
 * PA-148: remap bare `model_id` references across `planner_chats.last_model_id`,
 * `planner_workspaces.default_model_id`, `settings(planner_last_model_id)`,
 * `cron_jobs.model` (`agent = 'pocketagent'`), and `webhooks.model`
 * (`agent LIKE 'pocket:%'`) to the matching `planner_models.id` row (first by
 * `sort_order ASC, created_at ASC`, matching `readPlannerModelByModelId`).
 * Values already equal to a `planner_models.id` or unmatched by any row are
 * left unchanged.
 */
export function remapLegacyPlannerModelReferences(db: Db): void {
  db.exec(`
    UPDATE planner_chats
       SET last_model_id = COALESCE(
         (SELECT m.id FROM planner_models m WHERE m.id = planner_chats.last_model_id LIMIT 1),
         (SELECT m.id FROM planner_models m WHERE m.model_id = planner_chats.last_model_id ORDER BY m.sort_order ASC, m.created_at ASC LIMIT 1),
         last_model_id
       )
     WHERE last_model_id IS NOT NULL;

    UPDATE planner_workspaces
       SET default_model_id = COALESCE(
         (SELECT m.id FROM planner_models m WHERE m.id = planner_workspaces.default_model_id LIMIT 1),
         (SELECT m.id FROM planner_models m WHERE m.model_id = planner_workspaces.default_model_id ORDER BY m.sort_order ASC, m.created_at ASC LIMIT 1),
         default_model_id
       )
     WHERE default_model_id IS NOT NULL;

    UPDATE settings
       SET value = COALESCE(
         (SELECT m.id FROM planner_models m WHERE m.id = settings.value LIMIT 1),
         (SELECT m.id FROM planner_models m WHERE m.model_id = settings.value ORDER BY m.sort_order ASC, m.created_at ASC LIMIT 1),
         value
       )
     WHERE key = 'planner_last_model_id' AND value != '';

    UPDATE cron_jobs
       SET model = COALESCE(
         (SELECT m.id FROM planner_models m WHERE m.id = cron_jobs.model LIMIT 1),
         (SELECT m.id FROM planner_models m WHERE m.model_id = cron_jobs.model ORDER BY m.sort_order ASC, m.created_at ASC LIMIT 1),
         model
       )
     WHERE agent = 'pocketagent' AND model IS NOT NULL;

    UPDATE webhooks
       SET model = COALESCE(
         (SELECT m.id FROM planner_models m WHERE m.id = webhooks.model LIMIT 1),
         (SELECT m.id FROM planner_models m WHERE m.model_id = webhooks.model ORDER BY m.sort_order ASC, m.created_at ASC LIMIT 1),
         model
       )
     WHERE agent LIKE 'pocket:%' AND model IS NOT NULL;
  `);
}

function migratePlannerProvidersSchema(db: Db): void {
  db.exec(PLANNER_PROVIDERS_DDL);
  const existingProviderTable = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'planner_providers'")
    .get() as { sql?: string } | undefined;
  const providerCols = new Set(
    (db.prepare('PRAGMA table_info(planner_providers)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  const hasEndpointsJson = providerCols.has('endpoints_json');
  const hasGrpcUrl = providerCols.has('grpc_url');
  const requiredProviderKinds = [
    "'openai'",
    "'anthropic'",
    "'gemini'",
    "'live-stt'",
    "'audio-openai'",
    "'image-openai'",
    "'ideogram'",
  ];
  if (
    existingProviderTable?.sql &&
    (!hasEndpointsJson ||
      requiredProviderKinds.some((k) => !existingProviderTable.sql!.includes(k)))
  ) {
    db.pragma('foreign_keys = OFF');
    try {
      const widenTx = db.transaction(() => {
        const endpointsSelect = hasEndpointsJson
          ? 'endpoints_json'
          : `CASE
               WHEN kind IN ('deepseek', 'opencode-zen', 'opencode-go') THEN '["openai","anthropic"]'
               WHEN kind IN ('anthropic', 'claude-oauth') THEN '["anthropic"]'
               ELSE '["openai"]'
             END`;
        const grpcUrlSelect = hasGrpcUrl ? 'grpc_url' : 'NULL';
        db.exec(`
          CREATE TABLE planner_providers_new (
            id                TEXT PRIMARY KEY,
            label             TEXT NOT NULL,
            kind              TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (kind IN ('openai-compatible', 'openai', 'anthropic', 'deepseek', 'opencode-zen', 'opencode-go', 'gemini', 'live-stt', 'audio-openai', 'image-openai', 'ideogram', 'claude-oauth', 'codex-oauth', 'gemini-oauth', 'antigravity-oauth')),
            base_url          TEXT NOT NULL,
            grpc_url          TEXT,
            endpoints_json    TEXT NOT NULL DEFAULT '["openai"]',
            secret_ciphertext TEXT,
            allow_unattended  INTEGER NOT NULL DEFAULT 0,
            sort_order        INTEGER NOT NULL DEFAULT 0,
            created_at        INTEGER NOT NULL,
            last_tested_at    INTEGER,
            last_error        TEXT
          );
          INSERT INTO planner_providers_new (
            id, label, kind, base_url, grpc_url, endpoints_json, secret_ciphertext, allow_unattended,
            sort_order, created_at, last_tested_at, last_error
          )
          SELECT
            id, label, kind, base_url, ${grpcUrlSelect}, ${endpointsSelect}, secret_ciphertext, allow_unattended,
            sort_order, created_at, last_tested_at, last_error
          FROM planner_providers;
          DROP TABLE planner_providers;
          ALTER TABLE planner_providers_new RENAME TO planner_providers;
          CREATE INDEX IF NOT EXISTS idx_planner_providers_sort
            ON planner_providers (sort_order, created_at);
        `);
      });
      widenTx();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  } else if (providerCols.size > 0 && !hasGrpcUrl) {
    // PA-316: additive nullable gRPC override column for `live-stt` providers.
    db.exec('ALTER TABLE planner_providers ADD COLUMN grpc_url TEXT');
  }
  const modelCols = new Set(
    (db.prepare('PRAGMA table_info(planner_models)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (modelCols.size === 0 || modelCols.has('provider_id')) {
    return;
  }

  const legacyBaseUrl = (readSetting(db, 'planner_llm_base_url') ?? '').trim();
  const legacyApiKey = readSetting(db, 'planner_llm_api_key') ?? '';
  const modelCount = (
    db.prepare('SELECT COUNT(*) AS cnt FROM planner_models').get() as { cnt: number }
  ).cnt;

  const tx = db.transaction(() => {
    if (legacyBaseUrl.length > 0 || legacyApiKey.length > 0 || modelCount > 0) {
      db.prepare(
        `INSERT OR IGNORE INTO planner_providers (
           id, label, kind, base_url, secret_ciphertext, allow_unattended, sort_order, created_at, last_tested_at, last_error
         ) VALUES ('default', 'Default', 'openai-compatible', ?, NULL, 0, 0, ?, NULL, NULL)`,
      ).run(legacyBaseUrl, Date.now());
      if (legacyBaseUrl.length > 0) {
        writeSetting(db, 'planner_llm_base_url', '');
      }
    }

    db.exec(`
      CREATE TABLE planner_models_new (
        id                TEXT PRIMARY KEY,
        provider_id       TEXT NOT NULL REFERENCES planner_providers (id) ON DELETE CASCADE,
        model_id          TEXT NOT NULL,
        label             TEXT NOT NULL,
        sort_order        INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL,
        supports_effort   INTEGER NOT NULL DEFAULT 1,
        default_effort    TEXT,
        context_window    INTEGER,
        max_output_tokens INTEGER,
        prompt_caching    INTEGER,
        price_input       REAL,
        price_output      REAL,
        price_cache_read  REAL,
        price_cache_write REAL,
        supports_images   INTEGER,
        supports_pdf      INTEGER,
        capabilities_json TEXT,
        sample_rate_hz    INTEGER,
        stt_streaming_mode  TEXT,
        stt_has_eou         INTEGER,
        stt_has_punctuation INTEGER,
        stt_multilingual    INTEGER
      );

      INSERT INTO planner_models_new (
        id, provider_id, model_id, label, sort_order, created_at,
        supports_effort, default_effort, context_window, max_output_tokens,
        prompt_caching, price_input, price_output, price_cache_read,
        price_cache_write, supports_images, supports_pdf, capabilities_json, sample_rate_hz,
        stt_streaming_mode, stt_has_eou, stt_has_punctuation, stt_multilingual
      )
      SELECT
        id, 'default', model_id, label, sort_order, created_at,
        supports_effort, default_effort, context_window, max_output_tokens,
        prompt_caching, price_input, price_output, price_cache_read,
        price_cache_write, supports_images, supports_pdf, capabilities_json, sample_rate_hz,
        stt_streaming_mode, stt_has_eou, stt_has_punctuation, stt_multilingual
      FROM planner_models;

      DROP TABLE planner_models;
      ALTER TABLE planner_models_new RENAME TO planner_models;
      CREATE INDEX IF NOT EXISTS idx_planner_models_sort ON planner_models (sort_order);
      CREATE INDEX IF NOT EXISTS idx_planner_models_provider ON planner_models (provider_id, sort_order);
    `);

    remapLegacyPlannerModelReferences(db);
  });

  tx();
}

/**
 * PA-305: Migrates any legacy `'audio'` entries in `planner_models.capabilities_json`
 * to explicit `'stt'` and/or `'tts'` capability tags using model-ID heuristics
 * (falling back to `['stt', 'tts']` when neither pattern matches). Idempotent.
 */
function migrateLegacyAudioModelCapabilities(db: Db): void {
  const rows = db
    .prepare(
      `SELECT id, model_id, capabilities_json
         FROM planner_models
        WHERE capabilities_json IS NOT NULL
          AND capabilities_json LIKE '%"audio"%'`,
    )
    .all() as { id: string; model_id: string; capabilities_json: string }[];
  if (rows.length === 0) return;

  const updateStmt = db.prepare('UPDATE planner_models SET capabilities_json = ? WHERE id = ?');
  const tx = db.transaction(() => {
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.capabilities_json);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      const strCaps = parsed.filter((item): item is string => typeof item === 'string');
      if (!strCaps.includes('audio')) continue;
      const migrated = normalizeCapabilities(strCaps, row.model_id);
      updateStmt.run(JSON.stringify(migrated), row.id);
    }
  });
  tx();
}

export function readWorkspaces(db: Db): string[] {
  const rows = db.prepare('SELECT path FROM workspaces ORDER BY path').all() as {
    path: string;
  }[];
  return rows.map((r) => r.path);
}

export function insertWorkspace(
  db: Db,
  wsPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const canonical = canonicalizePath(wsPath, { platform });
  if (platform === 'win32' || platform === 'darwin') {
    const key = canonicalPathKey(canonical, { platform });
    const existing = readWorkspaces(db).find(
      (row) => canonicalPathKey(row, { platform }) === key,
    );
    if (existing !== undefined) return;
  }
  db.prepare('INSERT OR IGNORE INTO workspaces (path, added_at) VALUES (?, ?)').run(
    canonical,
    Date.now(),
  );
}

export function deleteWorkspace(
  db: Db,
  wsPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const exact = db.prepare('DELETE FROM workspaces WHERE path = ?').run(wsPath).changes;
  if (exact > 0) return true;
  if (platform === 'win32' || platform === 'darwin') {
    const targetKey = canonicalPathKey(wsPath, { platform });
    let deleted = 0;
    for (const row of readWorkspaces(db)) {
      if (canonicalPathKey(row, { platform }) === targetKey) {
        deleted += db.prepare('DELETE FROM workspaces WHERE path = ?').run(row).changes;
      }
    }
    return deleted > 0;
  }
  return false;
}

/**
 * `env_keys_json` deliberately stores only the *names* of environment overrides,
 * never their values — the database must not become a place secrets accumulate.
 */
export function openDatabase(databasePath: string): Db {
  if (databasePath !== ':memory:') {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  }
  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as
    | { version: number }
    | undefined;
  let current = row?.version ?? 0;
  if (row === undefined) {
    db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  }

  for (let i = current; i < MIGRATIONS.length; i++) {
    const migration = MIGRATIONS[i];
    if (!migration) continue;
    db.exec(migration);
    current = i + 1;
  }
  // Schema-version migrations are positional. An already-deployed branch
  // recorded version 20 before the continuation columns were appended, so its
  // old checkpoint can equal this branch's current migration count. Probe the
  // two additive columns as a compatibility repair: this is idempotent and
  // makes that historical database upgrade on its next normal restart.
  const cronColumns = new Set(
    (db.prepare('PRAGMA table_info(cron_jobs)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!cronColumns.has('resume_agent_session_id')) {
    db.exec('ALTER TABLE cron_jobs ADD COLUMN resume_agent_session_id TEXT');
  }
  if (!cronColumns.has('delete_after_run')) {
    db.exec('ALTER TABLE cron_jobs ADD COLUMN delete_after_run INTEGER NOT NULL DEFAULT 0');
  }
  if (!cronColumns.has('retention_days')) {
    db.exec('ALTER TABLE cron_jobs ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 10');
  }
  if (!cronColumns.has('doc_workspace_id')) {
    db.exec('ALTER TABLE cron_jobs ADD COLUMN doc_workspace_id TEXT NULL');
  }
  // Same positional-migration hazard as above, but for `webhooks`: the
  // `auto_select_agent_model` migration was inserted mid-array (between the
  // prompt-template-map migration and the PA-6 planner migrations) rather
  // than appended, so a database whose checkpoint had already passed that
  // index before the migration landed skips it forever — the loop above only
  // checks a count, not which specific migrations ran. PA-21 (Jira): this is
  // exactly what made every webhook save 500 on a database in that state
  // (create/update always write this column; the raw "no such column" error
  // fell through as an unhandled 500). Probed the same idempotent way.
  const webhookColumns = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (webhookColumns.size > 0 && !webhookColumns.has('auto_select_agent_model')) {
    db.exec('ALTER TABLE webhooks ADD COLUMN auto_select_agent_model INTEGER NOT NULL DEFAULT 0');
  }
  // PA-26, same hazard once more: two feature branches that each *append* a
  // migration produce the same version count for different schemas, so a
  // database checkpointed by the other one skips this column forever. Every
  // `per-issue` delivery writes it (the upsert names it unconditionally), so a
  // miss would 500 the whole delivery path rather than degrade quietly —
  // exactly PA-21's failure. Probed idempotently for that reason.
  const issueSessionColumns = new Set(
    (db.prepare('PRAGMA table_info(webhook_issue_sessions)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (issueSessionColumns.size > 0 && !issueSessionColumns.has('agent')) {
    db.exec('ALTER TABLE webhook_issue_sessions ADD COLUMN agent TEXT');
  }
  // PA-68, the same hazard again and for the same reason: this migration was
  // appended on a feature branch, so a database checkpointed by a sibling
  // branch with the same migration count skips it forever. `recordAgentAuthProbe`
  // and `recordAgentInstall` name these columns unconditionally, so a miss
  // would 500 the Refresh action and every install rather than degrade quietly
  // — exactly PA-21's failure mode. Probed idempotently, one column at a time,
  // because a half-applied migration is the state this repair exists to fix.
  const agentDefaultColumns = new Set(
    (db.prepare('PRAGMA table_info(agent_defaults)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (agentDefaultColumns.size > 0) {
    for (const [name, ddl] of [
      ['last_auth_at', 'ALTER TABLE agent_defaults ADD COLUMN last_auth_at INTEGER'],
      ['last_auth_state', 'ALTER TABLE agent_defaults ADD COLUMN last_auth_state TEXT'],
      ['last_auth_detail', 'ALTER TABLE agent_defaults ADD COLUMN last_auth_detail TEXT'],
      ['last_install_at', 'ALTER TABLE agent_defaults ADD COLUMN last_install_at INTEGER'],
      ['last_install_ok', 'ALTER TABLE agent_defaults ADD COLUMN last_install_ok INTEGER'],
      ['last_install_error', 'ALTER TABLE agent_defaults ADD COLUMN last_install_error TEXT'],
      ['last_version', 'ALTER TABLE agent_defaults ADD COLUMN last_version TEXT'],
      ['last_version_at', 'ALTER TABLE agent_defaults ADD COLUMN last_version_at INTEGER'],
      ['last_latest_version', 'ALTER TABLE agent_defaults ADD COLUMN last_latest_version TEXT'],
      ['last_has_update', 'ALTER TABLE agent_defaults ADD COLUMN last_has_update INTEGER'],
    ] as const) {
      if (!agentDefaultColumns.has(name)) db.exec(ddl);
    }
  }
  // PA-28, same positional-migration hazard once more: a database whose
  // checkpoint already sat at or past this migration's index (see the two
  // repairs above for how that happens on a branch where a migration was
  // inserted rather than appended) would never create this table, and every
  // custom-provider query would then throw "no such table". Re-running the
  // *same* DDL constant the migration uses is idempotent (`IF NOT EXISTS`) and
  // cannot drift from it.
  db.exec(CUSTOM_CLAUDE_PROVIDERS_DDL);
  // PA-37, same positional-migration hazard once more: see `MCP_REGISTRIES_DDL`'s
  // own doc comment.
  db.exec(MCP_REGISTRIES_DDL);
  // PA-39, same positional-migration hazard as `auto_select_agent_model`
  // (PA-21) and `webhook_issue_sessions.agent` (PA-26) above: this migration
  // is appended at the tail of `MIGRATIONS`, but so could a second feature
  // branch's own tail append, landing at the same migration-count checkpoint
  // for a schema that never ran this one. `create`/`update` write both
  // columns unconditionally, so a miss would 500 the whole save path exactly
  // like PA-21's did. Probed idempotently for that reason.
  const webhookColumnsForSkipQueue = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (webhookColumnsForSkipQueue.size > 0 && !webhookColumnsForSkipQueue.has('skip_queue_label_enabled')) {
    db.exec('ALTER TABLE webhooks ADD COLUMN skip_queue_label_enabled INTEGER NOT NULL DEFAULT 0');
  }
  const deliveryColumnsForSkipQueue = new Set(
    (db.prepare('PRAGMA table_info(webhook_deliveries)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (
    deliveryColumnsForSkipQueue.size > 0 &&
    !deliveryColumnsForSkipQueue.has('queue_skipped_by_label')
  ) {
    db.exec('ALTER TABLE webhook_deliveries ADD COLUMN queue_skipped_by_label INTEGER NOT NULL DEFAULT 0');
  }
  // Same positional-migration hazard once more, for `agent_identity`:
  // `create`/`update` write it unconditionally, so a database whose
  // checkpoint already sat at or past this migration's tail index (another
  // branch's own tail append) would 500 the whole webhook save path on a
  // "no such column" error, exactly like PA-21's did. Probed idempotently.
  const webhookColumnsForAgentIdentity = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (webhookColumnsForAgentIdentity.size > 0 && !webhookColumnsForAgentIdentity.has('agent_identity')) {
    db.exec("ALTER TABLE webhooks ADD COLUMN agent_identity TEXT NOT NULL DEFAULT ''");
  }
  // PA-53, same positional-migration hazard once more: see `TELEGRAM_DDL`'s
  // own doc comment. Re-running the same DDL constant the migration uses is
  // idempotent (`IF NOT EXISTS`) and cannot drift from it.
  db.exec(TELEGRAM_DDL);
  // Same positional-migration hazard once more, for `mcp_registries.description`:
  // `create`/`update` don't write it unconditionally (it's optional), so a
  // miss here would silently drop the field rather than 500 — but it must
  // still be probed idempotently, or a database whose checkpoint already sat
  // at or past this migration's tail index would never gain the column and
  // every attempted description would vanish on save with no error at all.
  const mcpRegistryColumns = new Set(
    (db.prepare('PRAGMA table_info(mcp_registries)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (mcpRegistryColumns.size > 0 && !mcpRegistryColumns.has('description')) {
    db.exec('ALTER TABLE mcp_registries ADD COLUMN description TEXT');
  }
  if (mcpRegistryColumns.size > 0 && !mcpRegistryColumns.has('reported_instructions')) {
    db.exec('ALTER TABLE mcp_registries ADD COLUMN reported_instructions TEXT');
  }
  // PA-118, same hazard: the era cache columns. `recordEraVerdict` names them
  // unconditionally, so a miss would fail every MCP tool call.
  for (const [name, type] of [
    ['protocol_era', 'TEXT'],
    ['protocol_version', 'TEXT'],
    ['protocol_discover_json', 'TEXT'],
    ['protocol_checked_at', 'INTEGER'],
  ] as const) {
    if (mcpRegistryColumns.size > 0 && !mcpRegistryColumns.has(name)) {
      db.exec(`ALTER TABLE mcp_registries ADD COLUMN ${name} ${type}`);
    }
  }
  // PA-75, same positional-migration hazard: probe sessions.planner_chat_id
  // so any checkpoint that passed this count before the migration landed
  // still gains the provenance column.
  const sessionColumns = new Set(
    (db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (sessionColumns.size > 0 && !sessionColumns.has('planner_chat_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN planner_chat_id TEXT REFERENCES planner_chats(id) ON DELETE SET NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_planner_chat_id ON sessions (planner_chat_id)');
  }
  const plannerChatColumns = new Set(
    (db.prepare('PRAGMA table_info(planner_chats)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('parent_chat_id')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN parent_chat_id TEXT REFERENCES planner_chats(id) ON DELETE SET NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_planner_chats_parent ON planner_chats (parent_chat_id)');
  }
  // PA-96, same positional-migration hazard: a database that took another
  // branch's migration at this index skipped the `live_provider` column.
  const plannerWorkspaceColumns = new Set(
    (db.prepare('PRAGMA table_info(planner_workspaces)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (plannerWorkspaceColumns.size > 0 && !plannerWorkspaceColumns.has('live_provider')) {
    db.exec("ALTER TABLE planner_workspaces ADD COLUMN live_provider TEXT NOT NULL DEFAULT 'pipeline'");
  }
  // Same hazard for the starter-chips column: every insert writes it.
  if (plannerWorkspaceColumns.size > 0 && !plannerWorkspaceColumns.has('starter_prompts_json')) {
    db.exec('ALTER TABLE planner_workspaces ADD COLUMN starter_prompts_json TEXT');
  }
  // PA-106, same positional-migration hazard: probe planner_chats.cron_job_id
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('cron_job_id')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN cron_job_id TEXT REFERENCES cron_jobs(id) ON DELETE SET NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_planner_chats_cron ON planner_chats (cron_job_id)');
  }
  // Backfill cron_job_id for historical runs where cron_runs recorded agent_session_id
  if (plannerChatColumns.size > 0) {
    db.exec(`
      UPDATE planner_chats
         SET cron_job_id = (
           SELECT job_id FROM cron_runs
            WHERE cron_runs.agent_session_id = planner_chats.id
              AND job_id IS NOT NULL
            LIMIT 1
         )
       WHERE cron_job_id IS NULL
         AND EXISTS (
           SELECT 1 FROM cron_runs
            WHERE cron_runs.agent_session_id = planner_chats.id
              AND job_id IS NOT NULL
         )
    `);
  }
  // PA-113: probe planner_chats and planner_models reasoning effort / thinking columns
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('last_effort')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN last_effort TEXT');
  }
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('thinking_enabled')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN thinking_enabled INTEGER NOT NULL DEFAULT 1');
  }
  const plannerModelColumns = new Set(
    (db.prepare('PRAGMA table_info(planner_models)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('supports_effort')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN supports_effort INTEGER NOT NULL DEFAULT 1');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('default_effort')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN default_effort TEXT');
  }
  // PA-121, same positional-migration hazard as the two above.
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('context_window')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN context_window INTEGER');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('max_output_tokens')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN max_output_tokens INTEGER');
  }
  // PA-122, likewise.
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('prompt_caching')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN prompt_caching INTEGER');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('supports_images')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN supports_images INTEGER');
  }
  // PA-137, likewise.
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('supports_pdf')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN supports_pdf INTEGER');
  }
  // PA-253: model capability tags (JSON array of PlannerModelCapability; NULL = legacy ['chat']).
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('capabilities_json')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN capabilities_json TEXT');
  }
  // PA-305: optional audio sample rate in Hz (e.g. discovered from live-stt GET /v1/models).
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('sample_rate_hz')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN sample_rate_hz INTEGER');
  }
  // PA-316: optional STT transport & capability metadata (nullable for backward compatibility).
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('stt_streaming_mode')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN stt_streaming_mode TEXT');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('stt_has_eou')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN stt_has_eou INTEGER');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('stt_has_punctuation')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN stt_has_punctuation INTEGER');
  }
  if (plannerModelColumns.size > 0 && !plannerModelColumns.has('stt_multilingual')) {
    db.exec('ALTER TABLE planner_models ADD COLUMN stt_multilingual INTEGER');
  }
  for (const column of ['price_input', 'price_output', 'price_cache_read', 'price_cache_write']) {
    if (plannerModelColumns.size > 0 && !plannerModelColumns.has(column)) {
      db.exec(`ALTER TABLE planner_models ADD COLUMN ${column} REAL`);
    }
  }
  // PA-148 / PA-253 / PA-305: ensure `planner_providers` exists with widened kind CHECK
  // and `planner_models` has `provider_id` with `ON DELETE CASCADE`, attaching existing
  // models to `'default'` and remapping bare model_id references to row ids.
  migratePlannerProvidersSchema(db);
  // PA-305: migrate legacy `'audio'` capabilities to `'stt'`/`'tts'` losslessly.
  migrateLegacyAudioModelCapabilities(db);
  const customClaudeProviderColumns = new Set(
    (db.prepare('PRAGMA table_info(custom_claude_providers)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (customClaudeProviderColumns.size > 0 && !customClaudeProviderColumns.has('supports_effort')) {
    db.exec('ALTER TABLE custom_claude_providers ADD COLUMN supports_effort INTEGER NOT NULL DEFAULT 1');
  }
  if (customClaudeProviderColumns.size > 0 && !customClaudeProviderColumns.has('provider_id')) {
    db.exec('ALTER TABLE custom_claude_providers ADD COLUMN provider_id TEXT');
  }
  // PA-118, same positional-migration hazard: re-running the migration's own
  // DDL constant is idempotent (`IF NOT EXISTS`) and cannot drift from it.
  db.exec(MCP_SERVER_DDL);
  // PA-125, same positional-migration hazard: `insertWebhookDelivery` writes
  // `retry_of` unconditionally, so a miss would fail every delivery insert.
  const deliveryColumnsForRetry = new Set(
    (db.prepare('PRAGMA table_info(webhook_deliveries)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (deliveryColumnsForRetry.size > 0 && !deliveryColumnsForRetry.has('retry_of')) {
    db.exec('ALTER TABLE webhook_deliveries ADD COLUMN retry_of TEXT');
  }
  // PA-136, same positional-migration hazard: `insertPlannerQueuedPrompt`
  // writes `attachments_json` unconditionally.
  const plannerQueueColumns = new Set(
    (db.prepare('PRAGMA table_info(planner_prompt_queue)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (plannerQueueColumns.size > 0 && !plannerQueueColumns.has('attachments_json')) {
    db.exec('ALTER TABLE planner_prompt_queue ADD COLUMN attachments_json TEXT');
  }
  // PA-142, same positional-migration hazard: ensure `doc_workspaces`, `doc_files`,
  // and `planner_chats.doc_workspace_id` exist even if a sibling branch's migration
  // advanced the checkpoint count.
  db.exec(DOC_WORKSPACES_DDL);
  // PA-188, same positional-migration hazard: ensure `doc_workspaces.kind` exists.
  const docWorkspaceColumns = new Set(
    (db.prepare('PRAGMA table_info(doc_workspaces)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (docWorkspaceColumns.size > 0 && !docWorkspaceColumns.has('kind')) {
    db.exec("ALTER TABLE doc_workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'documents'");
  }
  if (docWorkspaceColumns.size > 0 && !docWorkspaceColumns.has('handwriting_recognition_enabled')) {
    db.exec('ALTER TABLE doc_workspaces ADD COLUMN handwriting_recognition_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (docWorkspaceColumns.size > 0 && !docWorkspaceColumns.has('note_autocomplete_mode')) {
    db.exec("ALTER TABLE doc_workspaces ADD COLUMN note_autocomplete_mode TEXT NOT NULL DEFAULT 'inherit'");
  }
  if (docWorkspaceColumns.size > 0 && !docWorkspaceColumns.has('note_dictation_cleanup_mode')) {
    db.exec("ALTER TABLE doc_workspaces ADD COLUMN note_dictation_cleanup_mode TEXT NOT NULL DEFAULT 'inherit'");
  }
  // PA-190 (Notes 3), same positional-migration hazard: ensure `note_vault_sync` exists.
  db.exec(NOTE_VAULT_SYNC_DDL);
  // PA-193 (Notes 6), same positional-migration hazard: ensure link/tag index tables exist.
  db.exec(NOTE_LINK_INDEX_DDL);
  // PA-329 (Notes Knowledge Studio, Phase 3), same positional-migration hazard:
  // ensure derived `note_knowledge_meta` table and indexes exist.
  db.exec(NOTE_KNOWLEDGE_META_DDL);
  // PA-203 (Notes v2 Foundation), same positional-migration hazard: ensure task index tables exist.
  db.exec(NOTE_TASK_INDEX_DDL);
  // PA-281 (Notes Annotations 1/5), same positional-migration hazard: ensure annotation index tables exist.
  db.exec(NOTE_ANNOTATION_INDEX_DDL);
  const noteLinkColumns = new Set(
    (db.prepare('PRAGMA table_info(note_links)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (noteLinkColumns.size > 0 && !noteLinkColumns.has('target_key')) {
    db.exec("ALTER TABLE note_links ADD COLUMN target_key TEXT NOT NULL DEFAULT ''");
  }
  const noteFileMetaColumns = new Set(
    (db.prepare('PRAGMA table_info(note_file_meta)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (noteFileMetaColumns.size > 0 && !noteFileMetaColumns.has('frontmatter_scalars_json')) {
    db.exec('ALTER TABLE note_file_meta ADD COLUMN frontmatter_scalars_json TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_note_links_ws_target_key ON note_links (workspace_id, target_key)');
  // PA-195 (Notes 8), same positional-migration hazard: ensure `note_captures`
  // and its `request_fingerprint` column exist.
  db.exec(NOTE_CAPTURES_DDL);
  const noteCaptureColumns = new Set(
    (db.prepare('PRAGMA table_info(note_captures)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (noteCaptureColumns.size > 0 && !noteCaptureColumns.has('request_fingerprint')) {
    db.exec('ALTER TABLE note_captures ADD COLUMN request_fingerprint TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_note_captures_created_at ON note_captures (created_at)');
  // Prune expired or over-cap `note_captures` rows on boot so vaults that stop
  // capturing do not retain capture text / template prefixes past 7 days.
  pruneNoteCaptures(db);
  // PA-331 (Notes Knowledge Studio, Phase 5), same positional-migration hazard:
  // ensure derived `note_feed_seen` table and indexes exist, and prune expired /
  // over-cap rows on boot.
  db.exec(NOTE_FEED_SEEN_DDL);
  pruneNoteFeedSeen(db);
  // PA-340 (Knowledge Import, Phase 1), same positional-migration hazard:
  // ensure `note_feed_source_secrets` and its `bound_origin` column exist.
  // Legacy rows without `bound_origin` default to `''` and fail closed
  // (token withheld with `tokenOriginMismatch: true`) until re-saved.
  db.exec(NOTE_FEED_SOURCE_SECRETS_DDL);
  const feedSecretColumns = new Set(
    (
      db.prepare('PRAGMA table_info(note_feed_source_secrets)').all() as { name: string }[]
    ).map((column) => column.name),
  );
  if (feedSecretColumns.size > 0 && !feedSecretColumns.has('bound_origin')) {
    db.exec(
      "ALTER TABLE note_feed_source_secrets ADD COLUMN bound_origin TEXT NOT NULL DEFAULT ''",
    );
  }
  // PA-341 (Knowledge Import, Phase 2), same positional-migration hazard:
  // ensure `note_import_items`, its triggers, `note_import_cursors`, and
  // PA-341 rework columns (`needs_refetch`, `incremental_next_url`,
  // `incremental_pending`, `source_url`) exist.
  // Deliberately NO pruning / TTL so skipped items remain deduplicated forever.
  db.exec(NOTE_IMPORT_QUEUE_DDL);
  const noteImportItemColumns = new Set(
    (
      db.prepare('PRAGMA table_info(note_import_items)').all() as { name: string }[]
    ).map((column) => column.name),
  );
  if (noteImportItemColumns.size > 0 && !noteImportItemColumns.has('needs_refetch')) {
    db.exec('ALTER TABLE note_import_items ADD COLUMN needs_refetch INTEGER NOT NULL DEFAULT 0');
  }
  const noteImportCursorColumns = new Set(
    (
      db.prepare('PRAGMA table_info(note_import_cursors)').all() as { name: string }[]
    ).map((column) => column.name),
  );
  if (noteImportCursorColumns.size > 0 && !noteImportCursorColumns.has('incremental_next_url')) {
    db.exec('ALTER TABLE note_import_cursors ADD COLUMN incremental_next_url TEXT');
  }
  if (noteImportCursorColumns.size > 0 && !noteImportCursorColumns.has('incremental_pending')) {
    db.exec(
      'ALTER TABLE note_import_cursors ADD COLUMN incremental_pending INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (noteImportCursorColumns.size > 0 && !noteImportCursorColumns.has('source_url')) {
    db.exec('ALTER TABLE note_import_cursors ADD COLUMN source_url TEXT');
  }
  // PA-342 (Knowledge Import, Phase 3), same positional-migration hazard:
  // ensure derived `note_github_repo_cache` and `note_import_jobs` tables exist.
  db.exec(NOTE_GITHUB_REPO_CACHE_DDL);
  db.exec(NOTE_IMPORT_JOBS_DDL);
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('doc_workspace_id')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN doc_workspace_id TEXT REFERENCES doc_workspaces(id) ON DELETE SET NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_planner_chats_doc_workspace ON planner_chats (doc_workspace_id)');
  }
  if (plannerChatColumns.size > 0 && !plannerChatColumns.has('deleted_at')) {
    db.exec('ALTER TABLE planner_chats ADD COLUMN deleted_at INTEGER');
  }
  if (plannerChatColumns.size > 0) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_planner_chats_deleted ON planner_chats (deleted_at DESC)');
  }
  // PA-165, same positional-migration hazard: `markChatRead` writes this table
  // on every chat view. The epoch is written once, the first time the table
  // exists, and orphaned marks (a pruned session, a deleted chat) are swept.
  db.exec(CHAT_READ_MARKS_DDL);
  db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`).run(
    CHAT_READ_MARKS_EPOCH_KEY,
    String(Date.now()),
  );
  db.exec(`
    DELETE FROM chat_read_marks
     WHERE (kind = 'session' AND id NOT IN (SELECT id FROM sessions))
        OR (kind = 'planner' AND id NOT IN (SELECT id FROM planner_chats WHERE deleted_at IS NULL))
  `);
  // PA-170, same positional-migration hazard: ensure `webhooks.auto_route`
  // (defaulting to `'off'` for existing rows) and `webhook_route_cache` exist.
  const webhookColumnsForAutoRoute = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (webhookColumnsForAutoRoute.size > 0 && !webhookColumnsForAutoRoute.has('auto_route')) {
    db.exec("ALTER TABLE webhooks ADD COLUMN auto_route TEXT NOT NULL DEFAULT 'off'");
  }
  db.exec(WEBHOOK_ROUTE_CACHE_DDL);
  // PA-171, same positional-migration hazard: every remote-routing column.
  for (const { table, column } of PA171_REMOTE_WEBHOOK_COLUMNS) {
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
    );
    if (columns.size > 0 && !columns.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
  }
  // PA-197, same positional-migration hazard: ensure the cross-webhook subject
  // index exists for echo suppression queries.
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_subject ON webhook_deliveries (issue_key, status, finished_at DESC)',
  );
  // PA-199, same positional-migration hazard: ensure durable-turn tables and
  // session restoration/continuation columns exist.
  db.exec(DURABLE_TURNS_DDL);
  const activeTurnsMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'active_turns'")
    .get() as { sql: string } | undefined;
  const activeTurnsColumns = new Set(
    (db.prepare('PRAGMA table_info(active_turns)').all() as { name: string }[]).map((c) => c.name),
  );
  if (
    activeTurnsMeta &&
    (!activeTurnsColumns.has('background_commands_json') ||
      !activeTurnsMeta.sql.includes("'question'"))
  ) {
    const hasBgCol = activeTurnsColumns.has('background_commands_json');
    const migrateActiveTurns = db.transaction(() => {
      db.exec(`
        CREATE TABLE active_turns_new (
          kind                     TEXT NOT NULL CHECK (kind IN ('session', 'planner_chat')),
          target_id                TEXT NOT NULL,
          origin                   TEXT NOT NULL CHECK (origin IN ('human', 'webhook', 'cron', 'mcp', 'subagent', 'telegram')),
          parent_chat_id           TEXT,
          webhook_delivery_id      TEXT,
          cron_run_id              TEXT,
          started_at               INTEGER NOT NULL,
          attempts                 INTEGER NOT NULL DEFAULT 0,
          is_wake                  INTEGER NOT NULL DEFAULT 0,
          parked_kind              TEXT CHECK (parked_kind IS NULL OR parked_kind IN ('approval', 'question', 'browser_help')),
          background_commands_json TEXT,
          PRIMARY KEY (kind, target_id)
        );
        INSERT INTO active_turns_new (
          kind, target_id, origin, parent_chat_id, webhook_delivery_id, cron_run_id,
          started_at, attempts, is_wake, parked_kind, background_commands_json
        )
        SELECT
          kind, target_id, origin, parent_chat_id, webhook_delivery_id, cron_run_id,
          started_at, attempts, is_wake, parked_kind, ${hasBgCol ? 'background_commands_json' : 'NULL'}
        FROM active_turns;
        DROP TABLE active_turns;
        ALTER TABLE active_turns_new RENAME TO active_turns;
        CREATE INDEX IF NOT EXISTS idx_active_turns_parent ON active_turns (parent_chat_id);
      `);
    });
    migrateActiveTurns();
  }
  const pa199SessionColumns = new Set(
    (db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name),
  );
  if (pa199SessionColumns.size > 0) {
    for (const { column, ddl } of PA199_SESSION_COLUMNS) {
      if (!pa199SessionColumns.has(column)) db.exec(ddl);
    }
    // PA-289: positional-migration guard for `sessions.holder_process_id`.
    if (!pa199SessionColumns.has('holder_process_id')) {
      db.exec('ALTER TABLE sessions ADD COLUMN holder_process_id TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_holder_process_id ON sessions (holder_process_id)');
    }
    // PA-290: positional-migration guard for Claude holder reattach columns.
    for (const { column, ddl } of PA290_SESSION_COLUMNS) {
      if (!pa199SessionColumns.has(column)) db.exec(ddl);
    }
  }
  db.exec(SESSION_MCP_TOKENS_DDL);
  db.exec(HOLDER_SHARED_SERVERS_DDL);
  // PA-199 (Round 6 Nit 2): persist `failed_reason` on `session_prompt_queue`
  // rows kept after failed boot re-activation rather than inferring it from
  // `sessions.status = 'error'`.
  const sessionPromptQueueColumns = new Set(
    (db.prepare('PRAGMA table_info(session_prompt_queue)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (sessionPromptQueueColumns.size > 0 && !sessionPromptQueueColumns.has('failed_reason')) {
    db.exec('ALTER TABLE session_prompt_queue ADD COLUMN failed_reason TEXT');
  }
  // PA-198 (Round 2): widen `planner_mailbox.kind` CHECK to include `'jira_event'`
  // so forwarded human Jira updates arrive via the durable idle mailbox rather
  // than steering `planner_prompt_queue` (preserving the PA-122 invariant).
  const mailboxSchemaRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'planner_mailbox'")
    .get() as { sql: string } | undefined;
  if (mailboxSchemaRow?.sql && !mailboxSchemaRow.sql.includes("'jira_event'")) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE planner_mailbox_new (
          id                 TEXT PRIMARY KEY,
          chat_id            TEXT NOT NULL,
          subagent_id        TEXT NOT NULL,
          kind               TEXT NOT NULL CHECK (kind IN ('coding_agent', 'pocket_agent', 'timer', 'jira_event')),
          status             TEXT NOT NULL,
          summary            TEXT NOT NULL,
          claimed_by_turn_id TEXT,
          created_at         INTEGER NOT NULL
        );
        INSERT INTO planner_mailbox_new
          (id, chat_id, subagent_id, kind, status, summary, claimed_by_turn_id, created_at)
        SELECT id, chat_id, subagent_id, kind, status, summary, claimed_by_turn_id, created_at
          FROM planner_mailbox;
        DROP TABLE planner_mailbox;
        ALTER TABLE planner_mailbox_new RENAME TO planner_mailbox;
        CREATE INDEX IF NOT EXISTS idx_planner_mailbox_chat ON planner_mailbox (chat_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_planner_mailbox_claim ON planner_mailbox (chat_id, claimed_by_turn_id);
      `);
    })();
  }
  // PA-198, same positional-migration hazard: ensure `review_loops` and
  // `webhooks.review_loop_json` exist, along with review-loop hardening columns.
  db.exec(REVIEW_LOOPS_DDL);
  const reviewLoopColumns = new Set(
    (db.prepare('PRAGMA table_info(review_loops)').all() as { name: string }[]).map((c) => c.name),
  );
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('last_review_verdict')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN last_review_verdict TEXT');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('max_rounds_hit')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN max_rounds_hit INTEGER NOT NULL DEFAULT 0');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('reviewer_baseline_refs')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN reviewer_baseline_refs TEXT');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('current_labels_json')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN current_labels_json TEXT');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('bot_comment_ids_json')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN bot_comment_ids_json TEXT');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('failed_reviewers_json')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN failed_reviewers_json TEXT');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('jira_transitioned_in_review')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN jira_transitioned_in_review INTEGER NOT NULL DEFAULT 0');
  }
  if (reviewLoopColumns.size > 0 && !reviewLoopColumns.has('jira_removed_agent_ready')) {
    db.exec('ALTER TABLE review_loops ADD COLUMN jira_removed_agent_ready INTEGER NOT NULL DEFAULT 0');
  }
  const webhookColumnsForReviewLoop = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map((c) => c.name),
  );
  if (webhookColumnsForReviewLoop.size > 0 && !webhookColumnsForReviewLoop.has('review_loop_json')) {
    db.exec('ALTER TABLE webhooks ADD COLUMN review_loop_json TEXT');
  }
  // PA-200, same positional-migration hazard: ensure `epic_orchestrations`,
  // `epic_orchestration_children`, `epic_orchestration_echo_keys`, hardening
  // columns, and `webhooks.epic_orchestration_json` exist.
  db.exec(EPIC_ORCHESTRATIONS_DDL);
  const epicOrchColumns = new Set(
    (db.prepare('PRAGMA table_info(epic_orchestrations)').all() as { name: string }[]).map((c) => c.name),
  );
  if (epicOrchColumns.size > 0) {
    if (!epicOrchColumns.has('base_commit')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN base_commit TEXT');
    }
    if (!epicOrchColumns.has('plan_locked')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN plan_locked INTEGER NOT NULL DEFAULT 0');
    }
    if (!epicOrchColumns.has('jira_verified')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN jira_verified INTEGER NOT NULL DEFAULT 0');
    }
    if (!epicOrchColumns.has('last_review_verdict')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN last_review_verdict TEXT');
    }
    if (!epicOrchColumns.has('max_rounds_hit')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN max_rounds_hit INTEGER NOT NULL DEFAULT 0');
    }
    if (!epicOrchColumns.has('reviewer_baseline_refs')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN reviewer_baseline_refs TEXT');
    }
    if (!epicOrchColumns.has('prefetch_mode')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN prefetch_mode TEXT');
    }
    if (!epicOrchColumns.has('prefetch_note')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN prefetch_note TEXT');
    }
    if (!epicOrchColumns.has('current_labels_json')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN current_labels_json TEXT');
    }
    if (!epicOrchColumns.has('bot_comment_ids_json')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN bot_comment_ids_json TEXT');
    }
    if (!epicOrchColumns.has('reviewer_session_ids_json')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN reviewer_session_ids_json TEXT');
    }
    if (!epicOrchColumns.has('failed_reviewers_json')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN failed_reviewers_json TEXT');
    }
    if (!epicOrchColumns.has('jira_transitioned_in_review')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN jira_transitioned_in_review INTEGER NOT NULL DEFAULT 0');
    }
    if (!epicOrchColumns.has('jira_removed_agent_ready')) {
      db.exec('ALTER TABLE epic_orchestrations ADD COLUMN jira_removed_agent_ready INTEGER NOT NULL DEFAULT 0');
    }
  }
  const epicChildColumns = new Set(
    (db.prepare('PRAGMA table_info(epic_orchestration_children)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (epicChildColumns.size > 0 && !epicChildColumns.has('pending_approval')) {
    db.exec('ALTER TABLE epic_orchestration_children ADD COLUMN pending_approval INTEGER NOT NULL DEFAULT 0');
  }
  if (
    webhookColumnsForReviewLoop.size > 0 &&
    !webhookColumnsForReviewLoop.has('epic_orchestration_json')
  ) {
    db.exec('ALTER TABLE webhooks ADD COLUMN epic_orchestration_json TEXT');
  }
  // PA-215 / PA-217, same positional-migration hazard: ensure Page Watch tables & columns exist.
  db.exec(PAGE_WATCH_DDL);
  const seenQuestionCols = new Set(
    (
      db.prepare('PRAGMA table_info(page_watch_seen_questions)').all() as { name: string }[]
    ).map((r) => r.name),
  );
  if (seenQuestionCols.size > 0 && !seenQuestionCols.has('state')) {
    db.exec(
      `ALTER TABLE page_watch_seen_questions ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'pinned', 'dismissed'))`,
    );
  }
  if (seenQuestionCols.size > 0 && !seenQuestionCols.has('updated_at')) {
    db.exec('ALTER TABLE page_watch_seen_questions ADD COLUMN updated_at INTEGER');
  }
  // Same positional-migration hazard: `starred_notes` was inserted mid-array
  // (between `pinned_items` and `auth_passkeys`), so databases whose
  // `schema_version` had already passed that index skipped creating it and
  // failed `GET /api/notes/vaults/:id/tree` with "no such table: starred_notes".
  db.exec(PINNED_ITEMS_DDL);
  db.exec(STARRED_NOTES_DDL);
  // PA-225, same positional-migration hazard: ensure `auth_passkeys` exists.
  db.exec(AUTH_PASSKEYS_DDL);
  // PA-231, same positional-migration hazard: ensure `agent_commands_cache` exists.
  db.exec(AGENT_COMMANDS_CACHE_DDL);
  // PA-242, same positional-migration hazard: ensure `prompt_history` exists.
  db.exec(PROMPT_HISTORY_DDL);
  // PA-246, same positional-migration hazard: ensure autocomplete metrics tables exist.
  db.exec(AUTOCOMPLETE_METRICS_DDL);
  db.exec(AUTOCOMPLETE_EVENTS_DDL);
  // PA-308, same positional-migration hazard: ensure token usage & warmup columns exist.
  const acMetricsColsPa308 = new Set(
    (db.prepare('PRAGMA table_info(autocomplete_metrics)').all() as { name: string }[]).map((c) => c.name),
  );
  if (acMetricsColsPa308.size > 0) {
    for (const col of [
      'prompt_tokens',
      'completion_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'usage_requests',
      'req_warmup',
    ] as const) {
      if (!acMetricsColsPa308.has(col)) {
        db.exec(`ALTER TABLE autocomplete_metrics ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }
  const acEventsColsPa308 = new Set(
    (db.prepare('PRAGMA table_info(autocomplete_events)').all() as { name: string }[]).map((c) => c.name),
  );
  if (acEventsColsPa308.size > 0) {
    for (const col of ['prompt_tokens', 'completion_tokens', 'cache_read_tokens'] as const) {
      if (!acEventsColsPa308.has(col)) {
        db.exec(`ALTER TABLE autocomplete_events ADD COLUMN ${col} INTEGER`);
      }
    }
  }
  // PA-313: Separate prompt-bar and note-editor autocomplete metrics via `surface`.
  // Rebuild `autocomplete_metrics` atomically so `surface` joins the composite
  // PRIMARY KEY `(day, surface, source, model_id, wire_mode, device, context_level)`
  // while preserving all existing rows under `surface = 'prompt'`. Done as an
  // idempotent PRAGMA-guarded rebuild (like `active_turns` and `planner_mailbox`)
  // so both fresh DBs, pre-PA-308 DBs, and post-PA-308 DBs upgrade cleanly
  // regardless of positional `schema_version` checkpoints.
  const acMetricsInfoPa313 = db
    .prepare('PRAGMA table_info(autocomplete_metrics)')
    .all() as Array<{ name: string; pk: number }>;
  const acMetricsSurfaceCol = acMetricsInfoPa313.find((c) => c.name === 'surface');
  if (acMetricsInfoPa313.length > 0 && (!acMetricsSurfaceCol || acMetricsSurfaceCol.pk === 0)) {
    const hasSurfaceCol = Boolean(acMetricsSurfaceCol);
    const migrateAutocompleteMetricsPa313 = db.transaction(() => {
      db.exec(`
        CREATE TABLE autocomplete_metrics_new (
          day                 TEXT NOT NULL,
          surface             TEXT NOT NULL DEFAULT 'prompt' CHECK (surface IN ('prompt', 'note')),
          source              TEXT NOT NULL,
          model_id            TEXT NOT NULL DEFAULT '',
          wire_mode           TEXT NOT NULL DEFAULT '',
          device              TEXT NOT NULL,
          context_level       TEXT NOT NULL DEFAULT 'basic',
          shown               INTEGER NOT NULL DEFAULT 0,
          accepted_full       INTEGER NOT NULL DEFAULT 0,
          accepted_partial    INTEGER NOT NULL DEFAULT 0,
          accepted_chars      INTEGER NOT NULL DEFAULT 0,
          dismissed           INTEGER NOT NULL DEFAULT 0,
          typed_through       INTEGER NOT NULL DEFAULT 0,
          typed_through_chars INTEGER NOT NULL DEFAULT 0,
          diverged            INTEGER NOT NULL DEFAULT 0,
          req_answered        INTEGER NOT NULL DEFAULT 0,
          req_empty           INTEGER NOT NULL DEFAULT 0,
          req_filtered        INTEGER NOT NULL DEFAULT 0,
          req_error           INTEGER NOT NULL DEFAULT 0,
          req_timeout         INTEGER NOT NULL DEFAULT 0,
          req_skipped         INTEGER NOT NULL DEFAULT 0,
          req_warmup          INTEGER NOT NULL DEFAULT 0,
          lat_le_50           INTEGER NOT NULL DEFAULT 0,
          lat_le_100          INTEGER NOT NULL DEFAULT 0,
          lat_le_150          INTEGER NOT NULL DEFAULT 0,
          lat_le_250          INTEGER NOT NULL DEFAULT 0,
          lat_le_400          INTEGER NOT NULL DEFAULT 0,
          lat_le_600          INTEGER NOT NULL DEFAULT 0,
          lat_le_1000         INTEGER NOT NULL DEFAULT 0,
          lat_le_2000         INTEGER NOT NULL DEFAULT 0,
          lat_le_5000         INTEGER NOT NULL DEFAULT 0,
          lat_gt_5000         INTEGER NOT NULL DEFAULT 0,
          lat_sum_ms          INTEGER NOT NULL DEFAULT 0,
          prompt_tokens       INTEGER NOT NULL DEFAULT 0,
          completion_tokens   INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
          usage_requests      INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, surface, source, model_id, wire_mode, device, context_level)
        );
        INSERT INTO autocomplete_metrics_new (
          day, surface, source, model_id, wire_mode, device, context_level,
          shown, accepted_full, accepted_partial, accepted_chars,
          dismissed, typed_through, typed_through_chars, diverged,
          req_answered, req_empty, req_filtered, req_error, req_timeout, req_skipped, req_warmup,
          lat_le_50, lat_le_100, lat_le_150, lat_le_250, lat_le_400,
          lat_le_600, lat_le_1000, lat_le_2000, lat_le_5000, lat_gt_5000, lat_sum_ms,
          prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, usage_requests
        )
        SELECT
          day,
          ${hasSurfaceCol ? "CASE WHEN surface IN ('prompt', 'note') THEN surface ELSE 'prompt' END" : "'prompt'"},
          source, model_id, wire_mode, device, context_level,
          shown, accepted_full, accepted_partial, accepted_chars,
          dismissed, typed_through, typed_through_chars, diverged,
          req_answered, req_empty, req_filtered, req_error, req_timeout, req_skipped, req_warmup,
          lat_le_50, lat_le_100, lat_le_150, lat_le_250, lat_le_400,
          lat_le_600, lat_le_1000, lat_le_2000, lat_le_5000, lat_gt_5000, lat_sum_ms,
          prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, usage_requests
        FROM autocomplete_metrics;
        DROP TABLE autocomplete_metrics;
        ALTER TABLE autocomplete_metrics_new RENAME TO autocomplete_metrics;
        CREATE INDEX IF NOT EXISTS idx_autocomplete_metrics_day
          ON autocomplete_metrics (day);
      `);
    });
    migrateAutocompleteMetricsPa313();
  }
  const acEventsColsPa313 = new Set(
    (db.prepare('PRAGMA table_info(autocomplete_events)').all() as { name: string }[]).map((c) => c.name),
  );
  if (acEventsColsPa313.size > 0 && !acEventsColsPa313.has('surface')) {
    db.exec(
      "ALTER TABLE autocomplete_events ADD COLUMN surface TEXT NOT NULL DEFAULT 'prompt' CHECK (surface IN ('prompt', 'note'))",
    );
  }
  // PA-259, same positional-migration hazard: ensure CI build watch tables exist.
  db.exec(CI_CONNECTIONS_DDL);
  db.exec(CI_WATCHES_DDL);
  // PA-301, same positional-migration hazard: ensure push-session routing columns & indexes exist.
  const webhookColsPa301 = new Set(
    (db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[]).map((c) => c.name),
  );
  if (webhookColsPa301.size > 0 && !webhookColsPa301.has('push_session_routing_json')) {
    db.exec('ALTER TABLE webhooks ADD COLUMN push_session_routing_json TEXT');
  }
  const deliveryColsPa301 = new Set(
    (db.prepare('PRAGMA table_info(webhook_deliveries)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (deliveryColsPa301.size > 0) {
    if (!deliveryColsPa301.has('routed_to_pushing_session')) {
      db.exec(
        'ALTER TABLE webhook_deliveries ADD COLUMN routed_to_pushing_session INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!deliveryColsPa301.has('push_watch_id')) {
      db.exec('ALTER TABLE webhook_deliveries ADD COLUMN push_watch_id TEXT');
    }
    if (!deliveryColsPa301.has('push_routing_fallback_reason')) {
      db.exec('ALTER TABLE webhook_deliveries ADD COLUMN push_routing_fallback_reason TEXT');
    }
  }
  if (pa199SessionColumns.size > 0 && !pa199SessionColumns.has('last_human_prompt_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_human_prompt_at INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_ci_watches_sha ON ci_watches (sha, pushed_at DESC)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_push_routing ON webhook_deliveries (webhook_id, session_id, routed_to_pushing_session, received_at DESC)',
  );
  // Frontend crash & unhandled error logs: ensure table exists on existing DBs.
  db.exec(CLIENT_ERRORS_DDL);
  // Distinguish explicitly saved user memories from automatically folded/consolidated ones.
  // Existing rows lack separate provenance (`source_chat_id` is NULL for both legacy
  // `memory_save` and consolidated long-term rows), so backfill them as `'auto'`.
  const memoryColsOrigin = new Set(
    (db.prepare('PRAGMA table_info(planner_memories)').all() as { name: string }[]).map((c) => c.name),
  );
  if (memoryColsOrigin.size > 0 && !memoryColsOrigin.has('origin')) {
    db.exec(
      "ALTER TABLE planner_memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'auto' CHECK (origin IN ('user', 'auto'))",
    );
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_planner_memories_workspace_origin ON planner_memories (workspace_id, origin, tier)',
  );
  // PA-337 / PA-338: ensure native APNs device, Live Activity token, and server metadata tables exist on existing DBs.
  db.exec(NATIVE_PUSH_DEVICES_DDL);
  db.exec(NATIVE_LIVE_ACTIVITY_TOKENS_DDL);
  db.exec(NATIVE_PUSH_META_DDL);
  // PA-321, same positional-migration hazard: ensure derived transcript search
  // tables, FTS5 virtual table, and triggers exist on existing DBs.
  db.exec(TRANSCRIPT_SEARCH_DDL);
  // Recycle bin snapshots for removed coding-agent sessions whose on-disk
  // transcript remains resumable via `agent_session_id`.
  db.exec(TRASHED_SESSIONS_DDL);
  db.prepare('UPDATE schema_version SET version = ?').run(current);

  return db;
}

/**
 * Anything still marked `starting`/`running` at boot belongs to a dead server,
 * so record it as `interrupted` rather than showing a session the user can
 * never reattach to.
 *
 * `keepAlive` holds the ids of sessions that were genuinely re-adopted from a
 * durable backend — those really are still running and must be left alone.
 */
export function markStaleSessionsInterrupted(
  db: Db,
  keepAlive: readonly string[] = [],
  now = Date.now(),
): number {
  const placeholders = keepAlive.map(() => '?').join(',');
  const exclusion = keepAlive.length > 0 ? ` AND id NOT IN (${placeholders})` : '';
  const result = db
    .prepare(
      `UPDATE sessions
         SET status = 'interrupted', ended_at = COALESCE(ended_at, ?), pid = NULL
       WHERE status IN ('starting', 'running')${exclusion}`,
    )
    .run(now, ...keepAlive);
  return result.changes;
}

export function purgeExpiredAuthSessions(db: Db, now = Date.now(), maxLifetimeMs = 0): number {
  if (maxLifetimeMs > 0) {
    return db
      .prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR created_at <= ?')
      .run(now, now - maxLifetimeMs).changes;
  }
  return db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now).changes;
}

/**
 * Directories hidden by default because they are build output, not work.
 *
 * Matched on basename. These are defaults only: an explicit row in
 * `project_visibility` overrides them either way, so unhiding `dist` sticks.
 */
export const AUTO_HIDDEN_DIRS: ReadonlySet<string> = new Set([
  '__pycache__',
  'node_modules',
  '.venv',
  'venv',
  '.git',
  'dist',
  'build',
  'target',
  'coverage',
  '.next',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
]);

export interface VisibilityRow {
  cwd: string;
  hidden: number;
}

export function readProjectVisibility(db: Db): Map<string, boolean> {
  const rows = db.prepare('SELECT cwd, hidden FROM project_visibility').all() as VisibilityRow[];
  return new Map(rows.map((r) => [r.cwd, r.hidden === 1]));
}

export function setProjectVisibility(
  db: Db,
  cwd: string,
  hidden: boolean,
  platform: NodeJS.Platform = process.platform,
): void {
  let target = cwd;
  if (platform === 'win32' || platform === 'darwin') {
    const key = canonicalPathKey(cwd, { platform });
    const rows = db.prepare('SELECT cwd FROM project_visibility').all() as { cwd: string }[];
    const match = rows.find((r) => canonicalPathKey(r.cwd, { platform }) === key);
    target = match ? match.cwd : canonicalizePath(cwd, { platform });
  }
  db.prepare(
    `INSERT INTO project_visibility (cwd, hidden, created_at) VALUES (?, ?, ?)
       ON CONFLICT(cwd) DO UPDATE SET hidden = excluded.hidden`,
  ).run(target, hidden ? 1 : 0, Date.now());
}

export function readHiddenChats(db: Db): Set<string> {
  const rows = db.prepare('SELECT conversation_id FROM hidden_chats').all() as {
    conversation_id: string;
  }[];
  return new Set(rows.map((r) => r.conversation_id));
}

export function readHiddenChatEntries(
  db: Db,
  limit = 200,
): Array<{ conversationId: string; createdAt: number }> {
  const rows = db
    .prepare(
      'SELECT conversation_id, created_at FROM hidden_chats ORDER BY created_at DESC LIMIT ?',
    )
    .all(limit) as { conversation_id: string; created_at: number }[];
  return rows.map((r) => ({ conversationId: r.conversation_id, createdAt: r.created_at }));
}

export function hasHiddenChat(db: Db, conversationId: string): boolean {
  const row = db
    .prepare('SELECT 1 AS hit FROM hidden_chats WHERE conversation_id = ?')
    .get(conversationId) as { hit: number } | undefined;
  return row !== undefined;
}

export function hideChat(db: Db, conversationId: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO hidden_chats (conversation_id, created_at) VALUES (?, ?)',
  ).run(conversationId, Date.now());
}

export function unhideChat(db: Db, conversationId: string): void {
  db.prepare('DELETE FROM hidden_chats WHERE conversation_id = ?').run(conversationId);
  // If a previously removed conversation is resumed or explicitly unhidden,
  // drop any archived session snapshot for it so it does not linger in trash.
  db.prepare('DELETE FROM trashed_sessions WHERE conversation_id = ?').run(conversationId);
}

const TRASHED_SESSIONS_DDL = `
  CREATE TABLE IF NOT EXISTS trashed_sessions (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT,
    agent           TEXT NOT NULL,
    title           TEXT NOT NULL,
    cwd             TEXT NOT NULL,
    transport       TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    deleted_at      INTEGER NOT NULL,
    row_json        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trashed_sessions_deleted ON trashed_sessions (deleted_at DESC);
  CREATE INDEX IF NOT EXISTS idx_trashed_sessions_conv ON trashed_sessions (conversation_id);
`;

export interface TrashedSessionRow {
  id: string;
  conversation_id: string | null;
  agent: string;
  title: string;
  cwd: string;
  transport: string;
  created_at: number;
  updated_at: number;
  deleted_at: number;
  row_json: string;
}

/**
 * Archive a removed coding-agent `sessions` row so it can be restored later
 * without changing `sessions` table semantics or letting `pruneOldSessions`
 * evict it. Deduplicates by `conversation_id` when present so repeated
 * resume/remove cycles keep only the freshest snapshot.
 */
export function insertTrashedSession(
  db: Db,
  row: SessionRow,
  deletedAt = Date.now(),
): void {
  const updatedAt = row.last_activity_at ?? row.ended_at ?? row.started_at ?? row.created_at;
  const tx = db.transaction(() => {
    if (row.agent_session_id) {
      // When a single remove/clear-finished call sweeps multiple historical
      // session rows sharing one `conversation_id`, keep the newest snapshot
      // rather than letting an older stopped row overwrite a fresher one.
      const existing = db
        .prepare(
          'SELECT id, updated_at, deleted_at FROM trashed_sessions WHERE conversation_id = ? AND id != ? ORDER BY updated_at DESC LIMIT 1',
        )
        .get(row.agent_session_id, row.id) as
        | { id: string; updated_at: number; deleted_at: number }
        | undefined;
      if (existing && existing.updated_at > updatedAt && deletedAt - existing.deleted_at <= 5000) {
        return;
      }
      db.prepare('DELETE FROM trashed_sessions WHERE conversation_id = ? AND id != ?').run(
        row.agent_session_id,
        row.id,
      );
    }
    db.prepare(
      `INSERT OR REPLACE INTO trashed_sessions
         (id, conversation_id, agent, title, cwd, transport, created_at, updated_at, deleted_at, row_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.agent_session_id,
      row.agent,
      row.title,
      row.cwd,
      row.transport,
      row.created_at,
      updatedAt,
      deletedAt,
      JSON.stringify(row),
    );
  });
  tx();
}

export function readTrashedSessions(db: Db, limit = 200): TrashedSessionRow[] {
  return db
    .prepare('SELECT * FROM trashed_sessions ORDER BY deleted_at DESC LIMIT ?')
    .all(limit) as TrashedSessionRow[];
}

export function readTrashedSession(db: Db, id: string): TrashedSessionRow | null {
  const row = db.prepare('SELECT * FROM trashed_sessions WHERE id = ?').get(id) as
    | TrashedSessionRow
    | undefined;
  return row ?? null;
}

export function deleteTrashedSessionsByConversationId(db: Db, conversationId: string): number {
  return db.prepare('DELETE FROM trashed_sessions WHERE conversation_id = ?').run(conversationId).changes;
}

/**
 * Re-insert a previously archived coding-agent session row into `sessions` and
 * remove any matching `hidden_chats` / `trashed_sessions` entries.
 *
 * Clamps `status` away from `starting`/`running` and clears live process ids so
 * a restored historical row can never masquerade as a live process.
 */
export function restoreTrashedSession(
  db: Db,
  id: string,
): { id: string; conversationId: string | null } | null {
  const tx = db.transaction((): { id: string; conversationId: string | null } | null => {
    const trashed = readTrashedSession(db, id);
    if (!trashed) return null;
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(trashed.row_json);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }
      parsed = { ...(raw as Record<string, unknown>) };
    } catch {
      return null;
    }

    parsed.id = trashed.id;
    if (parsed.status === 'starting' || parsed.status === 'running') {
      parsed.status = 'stopped';
    }
    parsed.pid = null;
    if ('holder_process_id' in parsed) parsed.holder_process_id = null;

    if (typeof parsed.planner_chat_id === 'string' && parsed.planner_chat_id.length > 0) {
      const parentExists = db
        .prepare('SELECT 1 AS hit FROM planner_chats WHERE id = ?')
        .get(parsed.planner_chat_id) as { hit: number } | undefined;
      if (!parentExists) parsed.planner_chat_id = null;
    }

    const validColumns = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name),
    );
    const cols: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!validColumns.has(key) || value === undefined) continue;
      cols.push(key);
      values.push(value);
    }
    if (cols.length === 0) return null;

    const placeholders = cols.map(() => '?').join(', ');
    db.prepare(`INSERT OR IGNORE INTO sessions (${cols.join(', ')}) VALUES (${placeholders})`).run(
      ...values,
    );

    if (trashed.conversation_id) {
      db.prepare('DELETE FROM hidden_chats WHERE conversation_id = ?').run(trashed.conversation_id);
      db.prepare('DELETE FROM trashed_sessions WHERE conversation_id = ?').run(
        trashed.conversation_id,
      );
    }
    db.prepare('DELETE FROM trashed_sessions WHERE id = ?').run(trashed.id);
    return { id: trashed.id, conversationId: trashed.conversation_id };
  });
  return tx();
}

export interface AgentDefaultsRow {
  agent_id: string;
  model: string | null;
  effort: string | null;
  /** Raw JSON of the agent's last-reported `ModelInfo[]` catalog; parsed by the caller. */
  models_json: string | null;
  updated_at: number;
  /** See `recordAgentRefresh`. Null until an explicit refresh has ever run for this agent. */
  last_refresh_at: number | null;
  /** 1/0/null, mirroring `last_refresh_at`'s "never asked" null. */
  last_refresh_ok: number | null;
  /** Set only when `last_refresh_ok` is 0. */
  last_refresh_error: string | null;
  /** PA-68. See `recordAgentAuthProbe`. Null until a probe has ever run. */
  last_auth_at: number | null;
  /** `'ready' | 'signed-out' | 'unknown'`, or null when never probed. */
  last_auth_state: string | null;
  /** The probe's own words, kept so `unknown` and `signed-out` are legible. */
  last_auth_detail: string | null;
  /** PA-68. See `recordAgentInstall`. Null until an install has been attempted. */
  last_install_at: number | null;
  /** 1/0/null, mirroring `last_install_at`'s "never attempted" null. */
  last_install_ok: number | null;
  /** The real install error, set only when `last_install_ok` is 0. */
  last_install_error: string | null;
  /** PA-90. Probed CLI version string, e.g. "2.1.278". Null when not probed or uninstalled. */
  last_version: string | null;
  last_version_at: number | null;
  /** PA-90. Newest version available on npm / catalog, e.g. "2.1.280". Null when unknown. */
  last_latest_version: string | null;
  /** PA-90. 1 if newer version available, 0 if up to date, null when unknown. */
  last_has_update: number | null;
}

export function readAgentDefaults(db: Db, agentId: string): AgentDefaultsRow | null {
  const row = db.prepare('SELECT * FROM agent_defaults WHERE agent_id = ?').get(agentId) as
    | AgentDefaultsRow
    | undefined;
  return row ?? null;
}

/**
 * Merge a partial observation into the cached row for one agent.
 *
 * Model, effort, and the model catalog arrive independently — from separate
 * `model_changed`/`effort_changed`/`models_available` events, often minutes
 * apart — so this is a read-modify-write upsert rather than a plain `INSERT
 * ... ON CONFLICT`: an omitted field must keep whatever was already cached
 * instead of being clobbered back to null.
 */
export function writeAgentDefaults(
  db: Db,
  agentId: string,
  patch: { model?: string | null; effort?: string | null; modelsJson?: string | null },
): void {
  const existing = readAgentDefaults(db, agentId);
  const model = patch.model !== undefined ? patch.model : (existing?.model ?? null);
  const effort = patch.effort !== undefined ? patch.effort : (existing?.effort ?? null);
  const modelsJson = patch.modelsJson !== undefined ? patch.modelsJson : (existing?.models_json ?? null);
  db.prepare(
    `INSERT INTO agent_defaults (agent_id, model, effort, models_json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         model = excluded.model, effort = excluded.effort, models_json = excluded.models_json,
         updated_at = excluded.updated_at`,
  ).run(agentId, model, effort, modelsJson, Date.now());
}

/**
 * Record the outcome of one explicit, user-initiated refresh (Settings'
 * "Coding Agents" section, `POST /api/agents/refresh`) — see
 * `AgentDefaultsRow.last_refresh_at`'s doc comment for why this is a separate
 * write from `writeAgentDefaults`'s own `updated_at`. Only the refresh
 * bookkeeping columns are touched; `model`/`effort`/`models_json` are carried
 * forward unchanged from whatever is already cached (a failed refresh must
 * not blank out a catalog a previous success — live session or refresh —
 * already populated). Call `writeAgentDefaults` first when a refresh
 * actually obtained a fresh catalog; this only stamps the attempt itself.
 */
export function recordAgentRefresh(
  db: Db,
  agentId: string,
  result: { ok: true } | { ok: false; error: string },
): void {
  const existing = readAgentDefaults(db, agentId);
  db.prepare(
    `INSERT INTO agent_defaults
       (agent_id, model, effort, models_json, updated_at, last_refresh_at, last_refresh_ok, last_refresh_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_refresh_at = excluded.last_refresh_at,
         last_refresh_ok = excluded.last_refresh_ok,
         last_refresh_error = excluded.last_refresh_error`,
  ).run(
    agentId,
    existing?.model ?? null,
    existing?.effort ?? null,
    existing?.models_json ?? null,
    existing?.updated_at ?? Date.now(),
    Date.now(),
    result.ok ? 1 : 0,
    result.ok ? null : result.error,
  );
}

/**
 * Cache one authentication probe's answer (PA-68).
 *
 * Read-modify-write for the same reason `recordAgentRefresh` is: only this
 * group of columns is touched, so a probe never blanks a model catalog a live
 * session populated, and a refresh never blanks a probe result.
 *
 * `detail` is stored even for `ready` because that is the string the UI shows
 * ("Signed in (claude.ai, enterprise)"), and for `unknown` it is the only
 * thing that makes the state actionable rather than mysterious.
 */
export function recordAgentAuthProbe(
  db: Db,
  agentId: string,
  result: { state: string; detail: string | null },
): void {
  const existing = readAgentDefaults(db, agentId);
  db.prepare(
    `INSERT INTO agent_defaults
       (agent_id, model, effort, models_json, updated_at, last_auth_at, last_auth_state, last_auth_detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_auth_at = excluded.last_auth_at,
         last_auth_state = excluded.last_auth_state,
         last_auth_detail = excluded.last_auth_detail`,
  ).run(
    agentId,
    existing?.model ?? null,
    existing?.effort ?? null,
    existing?.models_json ?? null,
    existing?.updated_at ?? Date.now(),
    Date.now(),
    result.state,
    result.detail,
  );
}

/**
 * Record the outcome of one install attempt (PA-68).
 *
 * The error is persisted but the log is not: a failed install has to stay
 * legible after the operator navigates away — otherwise "install failure
 * surfaces the real error" only holds while the SSE stream is open — but the
 * full npm output is process output, and this app does not store that.
 */
export function recordAgentInstall(
  db: Db,
  agentId: string,
  result: { ok: true } | { ok: false; error: string },
): void {
  const existing = readAgentDefaults(db, agentId);
  db.prepare(
    `INSERT INTO agent_defaults
       (agent_id, model, effort, models_json, updated_at, last_install_at, last_install_ok, last_install_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_install_at = excluded.last_install_at,
         last_install_ok = excluded.last_install_ok,
         last_install_error = excluded.last_install_error`,
  ).run(
    agentId,
    existing?.model ?? null,
    existing?.effort ?? null,
    existing?.models_json ?? null,
    existing?.updated_at ?? Date.now(),
    Date.now(),
    result.ok ? 1 : 0,
    result.ok ? null : result.error,
  );
}

/**
 * Record the outcome of one version and update check (PA-90).
 */
export function recordAgentVersion(
  db: Db,
  agentId: string,
  info: { version: string | null; latestVersion: string | null; hasUpdate: boolean | null },
): void {
  const existing = readAgentDefaults(db, agentId);
  db.prepare(
    `INSERT INTO agent_defaults
       (agent_id, model, effort, models_json, updated_at, last_version, last_version_at, last_latest_version, last_has_update)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_version = excluded.last_version,
         last_version_at = excluded.last_version_at,
         last_latest_version = excluded.last_latest_version,
         last_has_update = excluded.last_has_update`,
  ).run(
    agentId,
    existing?.model ?? null,
    existing?.effort ?? null,
    existing?.models_json ?? null,
    existing?.updated_at ?? Date.now(),
    info.version,
    Date.now(),
    info.latestVersion,
    info.hasUpdate === null ? null : info.hasUpdate ? 1 : 0,
  );
}

/** PA-231: one cached `(agent_id, cwd)` slash-command snapshot. */
export interface AgentCommandsCacheRow {
  agent_id: string;
  cwd: string;
  commands_json: string;
  updated_at: number;
}

function normalizeCacheCwd(cwd: string): string {
  const trimmed = cwd.trim();
  return trimmed ? canonicalPathKey(trimmed) : '';
}

/**
 * PA-231: write-through cache of the latest `commands_available` snapshot for
 * `(agentId, cwd)`. REPLACE semantics matching `commands_available` (an empty
 * array overwrites a previously non-empty list for the same `(agentId, cwd)`).
 */
export function writeAgentCommandsCache(
  db: Db,
  agentId: string,
  cwd: string,
  commandsJson: string,
  now = Date.now(),
): void {
  const normalizedCwd = normalizeCacheCwd(cwd);
  db.prepare(
    `INSERT INTO agent_commands_cache (agent_id, cwd, commands_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, cwd) DO UPDATE SET
         commands_json = excluded.commands_json,
         updated_at = excluded.updated_at`,
  ).run(agentId, normalizedCwd, commandsJson, now);
}

/**
 * PA-231: read the cached slash-command snapshot for `agentId`, preferring an
 * exact match on `cwd` (including any resolved alias passed in `alternateCwds`)
 * and optionally falling back to the agent's most recently updated entry from
 * another working directory.
 */
export function readAgentCommandsCache(
  db: Db,
  agentId: string,
  cwd?: string | null,
  options?: { alternateCwds?: readonly string[]; fallbackToLatest?: boolean },
): { row: AgentCommandsCacheRow; exactCwd: boolean } | null {
  const candidates: string[] = [];
  const pushCandidate = (raw: string | null | undefined) => {
    if (!raw) return;
    const normalized = normalizeCacheCwd(raw);
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };
  pushCandidate(cwd);
  for (const alt of options?.alternateCwds ?? []) pushCandidate(alt);

  const exactStmt = db.prepare(
    'SELECT agent_id, cwd, commands_json, updated_at FROM agent_commands_cache WHERE agent_id = ? AND cwd = ?',
  );
  for (const candidate of candidates) {
    const exact = exactStmt.get(agentId, candidate) as AgentCommandsCacheRow | undefined;
    if (exact) return { row: exact, exactCwd: true };
  }

  if (options?.fallbackToLatest === false) return null;

  const latest = db
    .prepare(
      `SELECT agent_id, cwd, commands_json, updated_at
         FROM agent_commands_cache
        WHERE agent_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
    )
    .get(agentId) as AgentCommandsCacheRow | undefined;
  return latest ? { row: latest, exactCwd: false } : null;
}

export interface CronJobRow {
  id: string;
  name: string;
  enabled: number;
  cron_expr: string;
  /** IANA zone name. */
  time_zone: string;
  /** `'preset' | 'expression'`. */
  schedule_kind: string;
  /** Raw JSON of a `CronSchedulePreset`; parsed by the caller. Non-null iff `schedule_kind` is `'preset'`. */
  preset_json: string | null;
  cwd: string;
  agent: string;
  /** PA-328: Attached `doc_workspaces.id` (valid only when `agent === 'pocketagent'`). */
  doc_workspace_id: string | null;
  /** `'none' | 'new-branch' | 'current-branch'`. */
  worktree_mode: string;
  model: string | null;
  effort: string | null;
  /** 1 when `effort` was set explicitly — including explicitly to null. See the migration comment. */
  effort_set: number;
  skip_permissions: number;
  prompt: string;
  /** `'skip' | 'allow'`. */
  overlap_policy: string;
  retention_days: number;
  resume_agent_session_id: string | null;
  delete_after_run: number;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_status: string | null;
  last_error: string | null;
}

export interface CronRunRow {
  id: string;
  /** Null once its job has been deleted; `job_name`/`agent` carry on without it. */
  job_id: string | null;
  job_name: string;
  agent: string;
  status: string;
  trigger: string;
  scheduled_for: number;
  started_at: number;
  finished_at: number | null;
  /** Not a foreign key — see the migration comment. */
  session_id: string | null;
  agent_session_id: string | null;
  cwd: string | null;
  error: string | null;
}

export function readCronJobs(db: Db): CronJobRow[] {
  return db.prepare('SELECT * FROM cron_jobs ORDER BY name').all() as CronJobRow[];
}

export function readCronJob(db: Db, id: string): CronJobRow | null {
  return (db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id) as CronJobRow | undefined) ?? null;
}

export function insertCronJob(
  db: Db,
  row: Partial<CronJobRow> &
    Pick<
      CronJobRow,
      | 'id'
      | 'name'
      | 'enabled'
      | 'cron_expr'
      | 'time_zone'
      | 'schedule_kind'
      | 'cwd'
      | 'agent'
      | 'prompt'
      | 'created_at'
      | 'updated_at'
    >,
): void {
  db.prepare(
    `INSERT INTO cron_jobs (
       id, name, enabled, cron_expr, time_zone, schedule_kind, preset_json,
       cwd, agent, doc_workspace_id, worktree_mode, model, effort, effort_set, skip_permissions,
       prompt, overlap_policy, retention_days, created_at, updated_at, next_run_at, last_run_at,
       last_run_status, last_error, resume_agent_session_id, delete_after_run
     ) VALUES (
       @id, @name, @enabled, @cron_expr, @time_zone, @schedule_kind, @preset_json,
       @cwd, @agent, @doc_workspace_id, @worktree_mode, @model, @effort, @effort_set, @skip_permissions,
       @prompt, @overlap_policy, @retention_days, @created_at, @updated_at, @next_run_at, @last_run_at,
       @last_run_status, @last_error, @resume_agent_session_id, @delete_after_run
     )`,
  ).run({
    preset_json: null,
    worktree_mode: 'none',
    model: null,
    effort: null,
    effort_set: 0,
    skip_permissions: 1,
    overlap_policy: 'skip',
    next_run_at: null,
    last_run_at: null,
    last_run_status: null,
    last_error: null,
    ...row,
    doc_workspace_id: row.doc_workspace_id ?? null,
    resume_agent_session_id: row.resume_agent_session_id ?? null,
    delete_after_run: row.delete_after_run ?? 0,
    retention_days: row.retention_days ?? 10,
  });
}

/** Columns `updateCronJob` is allowed to write. `id`/`created_at` are immutable. */
type CronJobPatch = Partial<Omit<CronJobRow, 'id' | 'created_at'>>;

/**
 * Merge a partial patch into one job row.
 *
 * Read-modify-write for the same reason `writeAgentDefaults` is: `PATCH
 * /api/cron/jobs/:id` is partial, so an omitted field must keep its value
 * rather than be clobbered to NULL. Absence is tested with `in`, never with a
 * null check, because `null` is a real value here — clearing `model`, or an
 * explicitly-default `effort`.
 */
export function updateCronJob(db: Db, id: string, patch: CronJobPatch): CronJobRow | null {
  const existing = readCronJob(db, id);
  if (existing === null) return null;

  const keys = Object.keys(patch).filter((k) => k in patch) as (keyof CronJobPatch)[];
  if (keys.length === 0) return existing;

  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE cron_jobs SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
  return readCronJob(db, id);
}

export function deleteCronJob(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id).changes > 0;
}

/**
 * Jobs this tick should consider — one indexed range scan.
 *
 * `next_run_at` is materialized on write rather than computed per tick, so a
 * hundred jobs cost one query instead of a hundred schedule solves.
 */
export function readDueCronJobs(db: Db, now: number): CronJobRow[] {
  return db
    .prepare(
      `SELECT * FROM cron_jobs
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at`,
    )
    .all(now) as CronJobRow[];
}

export function insertCronRun(db: Db, row: CronRunRow): void {
  db.prepare(
    `INSERT INTO cron_runs (
       id, job_id, job_name, agent, status, trigger, scheduled_for, started_at,
       finished_at, session_id, agent_session_id, cwd, error
     ) VALUES (
       @id, @job_id, @job_name, @agent, @status, @trigger, @scheduled_for, @started_at,
       @finished_at, @session_id, @agent_session_id, @cwd, @error
     )`,
  ).run(row);
}

export function updateCronRun(
  db: Db,
  id: string,
  patch: Partial<Omit<CronRunRow, 'id' | 'job_id'>>,
): void {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) return;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE cron_runs SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
}

export function readCronRun(db: Db, id: string): CronRunRow | null {
  return (db.prepare('SELECT * FROM cron_runs WHERE id = ?').get(id) as CronRunRow | undefined) ?? null;
}

/** Newest first. `jobId` omitted lists every job's runs, orphans included. */
export function readCronRuns(db: Db, opts: { jobId?: string; limit: number }): CronRunRow[] {
  if (opts.jobId !== undefined) {
    return db
      .prepare('SELECT * FROM cron_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(opts.jobId, opts.limit) as CronRunRow[];
  }
  return db
    .prepare('SELECT * FROM cron_runs ORDER BY started_at DESC LIMIT ?')
    .all(opts.limit) as CronRunRow[];
}

/** Runs that have not reached a terminal status yet. */
export function readActiveCronRuns(db: Db, jobId?: string): CronRunRow[] {
  const open = `status IN ('starting', 'running')`;
  if (jobId !== undefined) {
    return db
      .prepare(`SELECT * FROM cron_runs WHERE job_id = ? AND ${open}`)
      .all(jobId) as CronRunRow[];
  }
  return db.prepare(`SELECT * FROM cron_runs WHERE ${open}`).all() as CronRunRow[];
}

/**
 * Anything still `starting`/`running` at boot belongs to a dead server.
 *
 * No `keepAlive` exception, unlike `markStaleSessionsInterrupted`: a cron run
 * is always a structured session, and those never survive a restart — the SDK
 * owns the process, so there is nothing to re-adopt.
 */
export function markStaleCronRunsFailed(
  db: Db,
  now = Date.now(),
  excludeIds: readonly string[] = [],
): number {
  const exclusion =
    excludeIds.length > 0 ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
  return db
    .prepare(
      `UPDATE cron_runs
         SET status = 'failed',
             finished_at = COALESCE(finished_at, ?),
             error = COALESCE(error, 'The server restarted while this run was in progress.')
       WHERE status IN ('starting', 'running')${exclusion}`,
    )
    .run(now, ...excludeIds).changes;
}

/**
 * Keep run history bounded, per job rather than globally.
 *
 * Global pruning would let one every-15-minutes job evict a monthly job's
 * entire history within a day, which is exactly backwards: the rare job's runs
 * are the ones worth keeping.
 */
export function pruneOldCronRuns(db: Db, keepPerJob: number): number {
  return db
    .prepare(
      `DELETE FROM cron_runs
        WHERE status NOT IN ('starting', 'running')
          AND job_id IS NOT NULL
          AND id NOT IN (
            SELECT id FROM cron_runs AS r
             WHERE r.job_id = cron_runs.job_id
             ORDER BY started_at DESC
             LIMIT ?
          )`,
    )
    .run(keepPerJob).changes;
}

export function deleteCronRunsForJob(db: Db, jobId: string): number {
  return db.prepare('DELETE FROM cron_runs WHERE job_id = ?').run(jobId).changes;
}

/** Which conversations were produced by a scheduled run, for the home screen's badge. */
export interface McpClientTokenRow {
  id: string;
  label: string;
  token_sha256: string;
  token_prefix: string;
  scopes_json: string;
  created_at: number;
  last_seen_at: number | null;
  last_seen_ip: string | null;
  /** PA-171: the hub credential that minted this token, if a Hub did. */
  minted_by_hub_id?: string | null;
}

export interface McpOwnedWorkRow {
  kind: 'session' | 'planner_chat';
  target_id: string;
  client_id: string;
  client_label: string;
  depth: number;
  created_at: number;
}

/** PA-215: row in `page_watch_tokens` (`pax_` credential class). */
export interface PageWatchTokenRow {
  id: string;
  label: string;
  token_sha256: string;
  token_prefix: string;
  created_at: number;
  last_seen_at: number | null;
  last_seen_ip: string | null;
}

/** PA-215: row in `page_watches` linking a watch session to its Pocket Agent chat. */
export interface PageWatchRow {
  id: string;
  chat_id: string;
  workspace_id: string;
  preset: string;
  extraction_model_id: string | null;
  status: 'active' | 'stopped';
  tab_id: number | null;
  delta_count: number;
  question_count: number;
  created_at: number;
  last_delta_at: number | null;
  stopped_at: number | null;
}

/** PA-215 / PA-217: sha256 fingerprint & pin/dismiss state of a previously extracted question for a watch (zero page text). */
export interface PageWatchSeenQuestionRow {
  watch_id: string;
  fingerprint: string;
  question_id: string;
  state: 'active' | 'pinned' | 'dismissed';
  created_at: number;
  updated_at: number | null;
}

/** PA-217: integer tab ID contributing to a multi-tab Page Watch session (zero page text). */
export interface PageWatchTabRow {
  watch_id: string;
  tab_id: number;
  added_at: number;
}

/** PA-215: one-time seed flag for built-in Page Watch preset skills. */
export const PLANNER_PAGE_WATCH_PRESETS_SEEDED_KEY = 'planner_page_watch_presets_seeded';

/** PA-118: record that an MCP client started `targetId`. Idempotent. */
export function recordMcpOwnedWork(
  db: Db,
  row: Omit<McpOwnedWorkRow, 'created_at'> & { created_at?: number },
): void {
  db.prepare(
    `INSERT OR IGNORE INTO mcp_owned_work (kind, target_id, client_id, client_label, depth, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.kind, row.target_id, row.client_id, row.client_label, row.depth, row.created_at ?? Date.now());
}

export function readMcpOwnedWork(
  db: Db,
  kind: McpOwnedWorkRow['kind'],
  targetId: string,
): McpOwnedWorkRow | null {
  const row = db
    .prepare('SELECT * FROM mcp_owned_work WHERE kind = ? AND target_id = ?')
    .get(kind, targetId) as McpOwnedWorkRow | undefined;
  return row ?? null;
}

export function readMcpOwnedTargets(db: Db, kind: McpOwnedWorkRow['kind'], clientId?: string): McpOwnedWorkRow[] {
  return (
    clientId === undefined
      ? db.prepare('SELECT * FROM mcp_owned_work WHERE kind = ?').all(kind)
      : db.prepare('SELECT * FROM mcp_owned_work WHERE kind = ? AND client_id = ?').all(kind, clientId)
  ) as McpOwnedWorkRow[];
}

/**
 * PA-118: which conversations an MCP client started, for the home screen's
 * badge. Keyed on the conversation id (the session's `agent_session_id`) for
 * the same `representativeSessions` reason `readCronRunConversationIds` is.
 */
export function readMcpConversationClients(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT s.agent_session_id AS conversation_id, w.client_label AS label
         FROM mcp_owned_work w JOIN sessions s ON s.id = w.target_id
        WHERE w.kind = 'session' AND s.agent_session_id IS NOT NULL`,
    )
    .all() as { conversation_id: string; label: string }[];
  return new Map(rows.map((r) => [r.conversation_id, r.label]));
}

export function readCronRunConversationIds(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT agent_session_id, job_id FROM cron_runs
        WHERE agent_session_id IS NOT NULL AND job_id IS NOT NULL`,
    )
    .all() as { agent_session_id: string; job_id: string }[];
  return new Map(rows.map((r) => [r.agent_session_id, r.job_id]));
}

/**
 * PA-75: which conversations were spawned by a Pocket Agent chat, for the
 * home screen's badge and collapsible Subagents grouping. Keyed on the
 * conversation id for the same `representativeSessions` collapse reason
 * `readCronRunConversationIds` uses.
 */
export function readPlannerChatConversationIds(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT s.agent_session_id, s.planner_chat_id
         FROM sessions s
         JOIN planner_chats c ON c.id = s.planner_chat_id
        WHERE s.agent_session_id IS NOT NULL
          AND s.planner_chat_id IS NOT NULL
          AND c.deleted_at IS NULL`,
    )
    .all() as { agent_session_id: string; planner_chat_id: string }[];
  return new Map(rows.map((r) => [r.agent_session_id, r.planner_chat_id]));
}

/**
 * PA-75: which sessions were spawned by a Pocket Agent chat, keyed by session
 * id as a fallback for sessions whose agent_session_id has not yet been recorded.
 */
export function readPlannerChatSessionIds(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT s.id, s.planner_chat_id
         FROM sessions s
         JOIN planner_chats c ON c.id = s.planner_chat_id
        WHERE s.planner_chat_id IS NOT NULL
          AND c.deleted_at IS NULL`,
    )
    .all() as { id: string; planner_chat_id: string }[];
  return new Map(rows.map((r) => [r.id, r.planner_chat_id]));
}

/** Ids of soft-deleted Pocket Agent chats currently held in the recycle bin. */
export function readDeletedPlannerChatIds(db: Db): Set<string> {
  const rows = db
    .prepare('SELECT id FROM planner_chats WHERE deleted_at IS NOT NULL')
    .all() as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

// ---------------------------------------------------------------------------
// Inbound webhooks
// ---------------------------------------------------------------------------

export interface WebhookRow {
  id: string;
  name: string;
  /** Lowercase; the last segment of the delivery URL. Unique. */
  slug: string;
  enabled: number;
  /** `'jira' | 'bamboo'`. Discriminates every field below tagged "type-specific". */
  type: string;
  /** `'hmac' | 'bearer'`. */
  auth_mode: string;
  /** Plaintext, unavoidably — see the migration comment. */
  secret: string;
  /** sha256 of the bearer token, when `auth_mode` is `'bearer'`. Never recoverable. */
  auth_token_hash: string | null;
  secret_set_at: number;
  /** Raw JSON of a type-specific filter; parsed and validated by the caller. */
  filter_json: string;
  /**
   * Raw JSON of `JiraProjectMapEntry[]` (`type: 'jira'`) or `BambooPlanMapEntry[]`
   * (`type: 'bamboo'`) — a Bamboo webhook reuses this column keyed on `planKey`
   * rather than `projectKey`. `'[]'` means no per-project/per-plan routing. The
   * column kept its original name rather than being migrated to something
   * provider-neutral: it is already a typed container read back through the
   * schema matching `type`, and a rename would touch every read/write site for
   * no functional gain.
   */
  project_map_json: string;
  /**
   * Raw JSON of `JiraPromptTemplateMapEntry[]` (`type: 'jira'`, keyed on
   * `issueType`) or `BambooPromptTemplateMapEntry[]` (`type: 'bamboo'`, keyed
   * on `buildState`). `'[]'` means no per-issue-type/per-build-state template
   * routing.
   */
  prompt_template_map_json: string;
  cwd: string;
  agent: string;
  /** `'none' | 'new-branch' | 'current-branch'`. */
  worktree_mode: string;
  model: string | null;
  effort: string | null;
  /** 1 when `effort` was set explicitly — including explicitly to null. */
  effort_set: number;
  skip_permissions: number;
  auto_select_agent_model: number;
  prompt_template: string;
  /** `'per-delivery' | 'per-issue'`. */
  conversation_mode: string;
  /** `'skip' | 'allow'`, evaluated per conversation key. */
  overlap_policy: string;
  /**
   * `'queue' | 'allow'` — what to do when another agent is mid-turn in the
   * working tree this delivery would run in. Orthogonal to `overlap_policy`,
   * which is scoped to this webhook's own conversation rather than to a
   * directory that any trigger (or a human) can be working in.
   */
  directory_policy: string;
  /**
   * PA-39: 1 when this webhook honours the `skip-queue` Jira label as a
   * per-delivery override of `directory_policy` (to `allow`, for that
   * delivery only). Off by default — see `WebhookSpecCommon.skipQueueLabelEnabled`.
   */
  skip_queue_label_enabled: number;
  /**
   * The Jira display name this webhook's own comments are posted under —
   * see `WebhookSpecCommon.agentIdentity`. `''` means unknown.
   */
  agent_identity: string;
  /**
   * PA-170: `'off' | 'suggest' | 'auto'` — how unmapped project/plan keys are
   * handled against cached route detection. Optional on insert so existing test
   * row builders that predate it need not name it (defaults to `'off'`).
   */
  auto_route?: string;
  /**
   * PA-171: the Hub host id the top-level `cwd` lives on; NULL = this server.
   * Optional on insert for the same reason `auto_route` is.
   */
  host_id?: string | null;
  /** PA-198: raw JSON of `JiraReviewLoopConfig`, or NULL when unconfigured. */
  review_loop_json?: string | null;
  /** PA-200: raw JSON of `JiraEpicOrchestrationConfig`, or NULL when unconfigured. */
  epic_orchestration_json?: string | null;
  /** PA-301: raw JSON of `CiPushSessionRoutingConfig`, or NULL when unconfigured. */
  push_session_routing_json?: string | null;
  max_concurrent: number;
  store_payloads: number;
  created_at: number;
  updated_at: number;
  last_delivery_at: number | null;
  last_delivery_status: string | null;
  last_error: string | null;
}

export interface WebhookDeliveryRow {
  id: string;
  /** Null once its webhook has been deleted; the copied columns carry on without it. */
  webhook_id: string | null;
  webhook_name: string;
  agent: string;
  status: string;
  /** `'delivery' | 'test' | 'retry'`. */
  trigger: string;
  /** sha256 of the raw body. The idempotency key — see the migration comment. */
  body_hash: string | null;
  /** `X-Atlassian-Webhook-Identifier`, kept as a log hint only. Never a defence. */
  delivery_header: string | null;
  event: string | null;
  event_type: string | null;
  issue_key: string | null;
  project_key: string | null;
  actor: string | null;
  /** `'valid' | 'invalid' | 'missing' | 'skipped'`. */
  signature_state: string;
  /** Copied at delivery time, so history records what actually ran. */
  skip_permissions_enabled: number;
  /**
   * PA-39: 1 when this delivery actually bypassed the directory queue because
   * it carried the `skip-queue` label and its webhook had opted in. Stamped
   * at the same point `rendered_prompt` is (before the directory gate is even
   * reached), so it is visible even for a delivery that fails before it would
   * have queued.
   */
  queue_skipped_by_label: number;
  payload_json: string | null;
  payload_bytes: number;
  payload_truncated: number;
  rendered_prompt: string | null;
  /** Why it did not run, in words a human can act on. */
  reason: string | null;
  received_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** Not a foreign key — see the migration comment. */
  session_id: string | null;
  agent_session_id: string | null;
  /** PA-10: set instead of `session_id` when the agent was a Pocket Agent. Not a foreign key either. */
  planner_chat_id: string | null;
  cwd: string | null;
  error: string | null;
  /**
   * The working tree this delivery is (or was) waiting on, from `treeRootOf`.
   * Null for every delivery that never queued.
   */
  queue_key: string | null;
  queued_at: number | null;
  /**
   * The frozen `RunSpec` this delivery will run, as JSON — prompt included.
   * See the migration comment for why it is frozen rather than re-derived.
   */
  queued_spec_json: string | null;
  /**
   * PA-125: the delivery this one re-ran, when a human pressed Retry. Optional
   * on insert so the many row builders that predate it need not name it.
   */
  retry_of?: string | null;
  /** PA-171: the host this run was dispatched to; NULL for a run on this server. */
  remote_host_id?: string | null;
  /** PA-171: `session:<id>` / `chat:<id>` on `remote_host_id`. */
  remote_ref?: string | null;
  /** PA-171: `queued` | `running` | `awaiting_approval`, while open. */
  remote_state?: string | null;
  /** PA-301: 1 when routed directly to the attributed pushing coding session. */
  routed_to_pushing_session?: number;
  /** PA-301: `ci_watches.id` linked to this delivery, if matched. */
  push_watch_id?: string | null;
  /** PA-301: human-readable fallback reason when push-session routing was enabled and ineligible. */
  push_routing_fallback_reason?: string | null;
}

export interface WebhookIssueSessionRow {
  webhook_id: string;
  issue_key: string;
  agent_session_id: string | null;
  session_id: string | null;
  /** PA-10: the Pocket Agent chat handling this issue, for a pocket-agent webhook. */
  planner_chat_id: string | null;
  /**
   * PA-26: the agent this conversation belongs to — a coding agent id or a
   * `pocket:<id>`.
   *
   * NULL means *unknown* (a row written before this column existed), and it is
   * decided by whoever actually last ran the subject — recovered from the
   * delivery history by `readLastRunAgentForIssue` — never by assuming the next
   * delivery's agent is the owner, because an `agent_session_id` is not
   * portable across agents (PA-30). A row whose owner differs from the
   * delivery's effective agent is not this delivery's conversation, and
   * `WebhookService` starts a fresh one rather than resuming it.
   */
  agent: string | null;
  cwd: string;
  /**
   * PA-171: the Hub host id this conversation lives on; NULL = this server.
   * When set, `session_id` / `planner_chat_id` are ids on that host.
   * Optional on insert so row builders that predate it need not name it.
   */
  host_id?: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * A call to `/api/hooks/:slug` that matched no runnable webhook. See the
 * migration comment: `webhook_id`/`webhook_name` are only ever set for the
 * `'disabled'` case, and no request data beyond the slug is ever stored here.
 */
export interface WebhookHitLogRow {
  id: string;
  slug: string;
  webhook_id: string | null;
  webhook_name: string | null;
  /** `'unknown_slug' | 'disabled'`. */
  reason: string;
  received_at: number;
}

/** Statuses a delivery can still leave, mirroring `readActiveCronRuns`'s pair. */
const OPEN_DELIVERY = `status IN ('starting', 'running')`;

/**
 * Deliveries waiting on a working tree (PA-11).
 *
 * Deliberately a *third* class, in neither `OPEN_DELIVERY` nor
 * `NOISE_STATUSES`, and every consumer of those two had to be checked:
 *
 * - not open, because `capReason` counts open rows against the concurrency caps
 *   and a queued row holds no session — counting it would let a queue throttle
 *   itself — and because `markStaleWebhookDeliveriesFailed` force-fails every
 *   open row at boot, which would destroy work that was accepted with a 202;
 * - not noise, because pruning is what noise means, and a queued row is work
 *   that has not happened yet.
 */
const QUEUED_DELIVERY = `status = 'queued'`;

/**
 * Delivery statuses that represent noise rather than work.
 *
 * Pruned on their own budget: a bot spraying a leaked slug with bad signatures
 * would otherwise evict every real run's history within minutes.
 */
const NOISE_STATUSES = [
  'rejected',
  'invalid',
  'duplicate',
  'filtered',
  'throttled',
  'skipped',
] as const;

/** `status IN (…)` over `NOISE_STATUSES`, for a given table alias. */
function noisePredicate(alias: string, negate = false): string {
  const list = NOISE_STATUSES.map((s) => `'${s}'`).join(', ');
  return `${alias}status ${negate ? 'NOT IN' : 'IN'} (${list})`;
}

const NOISE_DELIVERY = noisePredicate('');

export function readWebhooks(db: Db): WebhookRow[] {
  return db.prepare('SELECT * FROM webhooks ORDER BY name').all() as WebhookRow[];
}

export function readWebhook(db: Db, id: string): WebhookRow | null {
  return (db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRow | undefined) ?? null;
}

/**
 * Look a webhook up by the URL segment that was requested.
 *
 * Lowercases the argument rather than relying on a case-insensitive collation:
 * storage is always lowercase (uppercase is rejected at the route so the URL you
 * typed is the URL you got), but an admin who pasted a mixed-case URL into Jira
 * should still reach their webhook rather than get an indistinguishable 404.
 */
export function readWebhookBySlug(db: Db, slug: string): WebhookRow | null {
  return (
    (db.prepare('SELECT * FROM webhooks WHERE slug = ?').get(slug.toLowerCase()) as
      | WebhookRow
      | undefined) ?? null
  );
}

export function insertWebhook(db: Db, row: WebhookRow): void {
  db.prepare(
    `INSERT INTO webhooks (
       id, name, slug, enabled, type, auth_mode, secret, auth_token_hash,
       secret_set_at, filter_json, project_map_json, prompt_template_map_json, review_loop_json, epic_orchestration_json, push_session_routing_json, cwd, agent, worktree_mode, model, effort,
       effort_set, skip_permissions, auto_select_agent_model, prompt_template, conversation_mode,
       overlap_policy, directory_policy, skip_queue_label_enabled, agent_identity, auto_route, host_id, max_concurrent, store_payloads,
       created_at, updated_at, last_delivery_at, last_delivery_status, last_error
     ) VALUES (
       @id, @name, @slug, @enabled, @type, @auth_mode, @secret, @auth_token_hash,
       @secret_set_at, @filter_json, @project_map_json, @prompt_template_map_json, @review_loop_json, @epic_orchestration_json, @push_session_routing_json, @cwd, @agent, @worktree_mode, @model, @effort,
       @effort_set, @skip_permissions, @auto_select_agent_model, @prompt_template, @conversation_mode,
       @overlap_policy, @directory_policy, @skip_queue_label_enabled, @agent_identity, @auto_route, @host_id, @max_concurrent, @store_payloads,
       @created_at, @updated_at, @last_delivery_at, @last_delivery_status, @last_error
     )`,
  ).run({
    ...row,
    auto_route: row.auto_route ?? 'off',
    host_id: row.host_id ?? null,
    review_loop_json: row.review_loop_json ?? null,
    epic_orchestration_json: row.epic_orchestration_json ?? null,
    push_session_routing_json: row.push_session_routing_json ?? null,
  });
}

/** Columns `updateWebhook` is allowed to write. `id`/`created_at` are immutable. */
type WebhookPatch = Partial<Omit<WebhookRow, 'id' | 'created_at'>>;

/**
 * Merge a partial patch into one webhook row.
 *
 * Read-modify-write for the same reason `updateCronJob` is: `PATCH
 * /api/webhooks/:id` is partial, so an omitted field must keep its value rather
 * than be clobbered to NULL. Absence is tested with `in`, never with a null
 * check, because `null` is a real value here — clearing `model`, or an
 * explicitly-default `effort`.
 */
export function updateWebhook(db: Db, id: string, patch: WebhookPatch): WebhookRow | null {
  const existing = readWebhook(db, id);
  if (existing === null) return null;

  const keys = Object.keys(patch).filter((k) => k in patch) as (keyof WebhookPatch)[];
  if (keys.length === 0) return existing;

  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE webhooks SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
  return readWebhook(db, id);
}

export function deleteWebhook(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM webhooks WHERE id = ?').run(id).changes > 0;
}

export function insertWebhookDelivery(db: Db, row: WebhookDeliveryRow): void {
  db.prepare(
    `INSERT INTO webhook_deliveries (
       id, webhook_id, webhook_name, agent, status, trigger, body_hash,
       delivery_header, event, event_type, issue_key, project_key, actor,
       signature_state, skip_permissions_enabled, queue_skipped_by_label, payload_json, payload_bytes,
       payload_truncated, rendered_prompt, reason, received_at, started_at,
       finished_at, session_id, agent_session_id, planner_chat_id, cwd, error,
       queue_key, queued_at, queued_spec_json, retry_of,
       remote_host_id, remote_ref, remote_state,
       routed_to_pushing_session, push_watch_id, push_routing_fallback_reason
     ) VALUES (
       @id, @webhook_id, @webhook_name, @agent, @status, @trigger, @body_hash,
       @delivery_header, @event, @event_type, @issue_key, @project_key, @actor,
       @signature_state, @skip_permissions_enabled, @queue_skipped_by_label, @payload_json, @payload_bytes,
       @payload_truncated, @rendered_prompt, @reason, @received_at, @started_at,
       @finished_at, @session_id, @agent_session_id, @planner_chat_id, @cwd, @error,
       @queue_key, @queued_at, @queued_spec_json, @retry_of,
       @remote_host_id, @remote_ref, @remote_state,
       @routed_to_pushing_session, @push_watch_id, @push_routing_fallback_reason
     )`,
  ).run({
    ...row,
    retry_of: row.retry_of ?? null,
    remote_host_id: row.remote_host_id ?? null,
    remote_ref: row.remote_ref ?? null,
    remote_state: row.remote_state ?? null,
    routed_to_pushing_session: row.routed_to_pushing_session ?? 0,
    push_watch_id: row.push_watch_id ?? null,
    push_routing_fallback_reason: row.push_routing_fallback_reason ?? null,
  });
}

export function updateWebhookDelivery(
  db: Db,
  id: string,
  patch: Partial<Omit<WebhookDeliveryRow, 'id' | 'webhook_id'>>,
): void {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) return;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE webhook_deliveries SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
}

export function readWebhookDelivery(db: Db, id: string): WebhookDeliveryRow | null {
  return (
    (db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as
      | WebhookDeliveryRow
      | undefined) ?? null
  );
}

export function readLatestWebhookDeliveryForChat(db: Db, chatId: string): WebhookDeliveryRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM webhook_deliveries WHERE planner_chat_id = ? ORDER BY received_at DESC LIMIT 1',
      )
      .get(chatId) as WebhookDeliveryRow | undefined) ?? null
  );
}

/**
 * Newest first. `webhookId` omitted lists every webhook's deliveries, orphans
 * included; `includeNoise` false hides the filtered/rejected majority, which is
 * what the UI wants by default — one Jira bulk edit buries the runs worth
 * looking at.
 */
export function readWebhookDeliveries(
  db: Db,
  opts: { webhookId?: string; limit: number; includeNoise?: boolean },
): WebhookDeliveryRow[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.webhookId !== undefined) {
    clauses.push('webhook_id = ?');
    params.push(opts.webhookId);
  }
  if (opts.includeNoise === false) {
    clauses.push(`NOT ${NOISE_DELIVERY}`);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(opts.limit);
  return db
    .prepare(`SELECT * FROM webhook_deliveries ${where} ORDER BY received_at DESC LIMIT ?`)
    .all(...params) as WebhookDeliveryRow[];
}

/** Deliveries that have not reached a terminal status yet. */
export function readActiveWebhookDeliveries(db: Db, webhookId?: string): WebhookDeliveryRow[] {
  if (webhookId !== undefined) {
    return db
      .prepare(`SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND ${OPEN_DELIVERY}`)
      .all(webhookId) as WebhookDeliveryRow[];
  }
  return db
    .prepare(`SELECT * FROM webhook_deliveries WHERE ${OPEN_DELIVERY}`)
    .all() as WebhookDeliveryRow[];
}

/**
 * PA-197: open deliveries for one subject key across *every* webhook on this
 * server, excluding the delivery currently being evaluated (`excludeId`).
 *
 * Any webhook's run on the same issue can post comments under the shared agent
 * Jira account, so echo suppression asks across all webhooks rather than only
 * the receiving one.
 */
export function readOpenWebhookDeliveriesForIssue(
  db: Db,
  issueKey: string,
  excludeId?: string | null,
): WebhookDeliveryRow[] {
  if (excludeId !== undefined && excludeId !== null) {
    return db
      .prepare(
        `SELECT * FROM webhook_deliveries
          WHERE issue_key = ?
            AND ${OPEN_DELIVERY}
            AND id != ?`,
      )
      .all(issueKey, excludeId) as WebhookDeliveryRow[];
  }
  return db
    .prepare(
      `SELECT * FROM webhook_deliveries
        WHERE issue_key = ?
          AND ${OPEN_DELIVERY}`,
    )
    .all(issueKey) as WebhookDeliveryRow[];
}

/**
 * PA-197: when the most recent webhook *run* for `issueKey` settled across
 * every webhook on this server, or `null` if none has settled.
 *
 * Noise rows (`filtered`, `skipped`, `throttled`, `rejected`, `invalid`,
 * `duplicate`) and `queued` rows never ran an agent, so they cannot produce
 * Jira echoes. A `failed` row counts only when it actually started a local
 * session, a Pocket Agent chat, or a remote run — a pre-start failure (e.g.
 * missing folder or unreachable remote host) never invoked an agent.
 */
export function readLastSettledWebhookDeliveryAtForIssue(
  db: Db,
  issueKey: string,
  excludeId?: string | null,
): number | null {
  const excludeClause = excludeId !== undefined && excludeId !== null ? 'AND id != ?' : '';
  const params: unknown[] =
    excludeId !== undefined && excludeId !== null ? [issueKey, excludeId] : [issueKey];
  const row = db
    .prepare(
      `SELECT MAX(finished_at) AS last_settled_at
         FROM webhook_deliveries
        WHERE issue_key = ?
          ${excludeClause}
          AND finished_at IS NOT NULL
          AND (
            status = 'succeeded'
            OR (
              status = 'failed'
              AND (session_id IS NOT NULL OR planner_chat_id IS NOT NULL OR remote_ref IS NOT NULL)
            )
          )`,
    )
    .get(...params) as { last_settled_at: number | null } | undefined;
  return row?.last_settled_at ?? null;
}

/** How many deliveries are mid-run right now, across every webhook. */
export function countActiveWebhookDeliveries(db: Db): number {
  // PA-171: a remote run holds no session *here*, so it does not spend this
  // server's session budget — the global cap exists to keep local slots free
  // for a human. It still counts against its own webhook's `max_concurrent`
  // (`capReason` reads those rows directly), and the target's caps apply there.
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM webhook_deliveries WHERE ${OPEN_DELIVERY} AND remote_host_id IS NULL`,
    )
    .get() as { n: number };
  return row.n;
}

/**
 * Deliveries parked on a working tree, oldest first.
 *
 * `RunQueue` is rebuilt from these at boot: the in-memory queue does not
 * survive a restart, but the frozen spec on each row does, so queued work
 * resumes rather than being silently dropped.
 */
export function readQueuedWebhookDeliveries(db: Db, webhookId?: string): WebhookDeliveryRow[] {
  if (webhookId !== undefined) {
    return db
      .prepare(
        `SELECT * FROM webhook_deliveries
          WHERE webhook_id = ? AND ${QUEUED_DELIVERY}
          ORDER BY queued_at ASC, received_at ASC`,
      )
      .all(webhookId) as WebhookDeliveryRow[];
  }
  return db
    .prepare(
      `SELECT * FROM webhook_deliveries
        WHERE ${QUEUED_DELIVERY}
        ORDER BY queued_at ASC, received_at ASC`,
    )
    .all() as WebhookDeliveryRow[];
}

/**
 * The agent that last *ran* for one subject, read from the delivery history.
 *
 * PA-30: the per-issue cache's `agent` column is NULL on rows written before
 * the column existed (PA-26), yet such a row still carries an
 * `agent_session_id` that belongs to whichever agent handled the issue back
 * then. Delivery rows are the durable record of that — every run inserts one
 * carrying its effective `agent` — so they can name an owner the cache row no
 * longer can. Only rows that actually *finished* running count: noise never
 * ran, a queued row has not run yet, and a `starting`/`running` row is the
 * delivery asking the question — the delivery's own row is inserted before it
 * runs, so counting it would always answer "the current agent".
 */
export function readLastRunAgentForIssue(
  db: Db,
  webhookId: string,
  issueKey: string,
): string | null {
  const row = db
    .prepare(
      `SELECT agent FROM webhook_deliveries
        WHERE webhook_id = ? AND issue_key = ?
          AND NOT ${NOISE_DELIVERY} AND NOT ${QUEUED_DELIVERY} AND NOT ${OPEN_DELIVERY}
        ORDER BY received_at DESC LIMIT 1`,
    )
    .get(webhookId, issueKey) as { agent: string } | undefined;
  return row?.agent ?? null;
}

/** PA-301: Record the latest human/MCP prompt timestamp on a coding session row. */
export function updateSessionLastHumanPromptAt(
  db: Db,
  sessionId: string,
  timestamp: number,
): void {
  db.prepare(
    `UPDATE sessions
        SET last_human_prompt_at = CASE
              WHEN last_human_prompt_at IS NULL OR last_human_prompt_at < ? THEN ?
              ELSE last_human_prompt_at
            END
      WHERE id = ?`,
  ).run(timestamp, timestamp, sessionId);
}

/** PA-301: Read persisted `last_human_prompt_at` for a session (or by conversation ID across resumes). */
export function readSessionLastHumanPromptAt(
  db: Db,
  sessionId: string,
  agentSessionId?: string | null,
): number | null {
  if (agentSessionId) {
    const row = db
      .prepare(
        `SELECT MAX(last_human_prompt_at) AS ts
           FROM sessions
          WHERE id = ? OR agent_session_id = ?`,
      )
      .get(sessionId, agentSessionId) as { ts: number | null } | undefined;
    return row?.ts ?? null;
  }
  const row = db
    .prepare('SELECT last_human_prompt_at AS ts FROM sessions WHERE id = ?')
    .get(sessionId) as { ts: number | null } | undefined;
  return row?.ts ?? null;
}

/**
 * PA-301: Count recent auto-routed CI failure deliveries to a pushing session
 * (tracking across resumed sessions via `agent_session_id` so resuming a
 * finished session never resets `maxAutoFixAttempts`).
 */
export function countRecentPushRoutedFailures(
  db: Db,
  opts: {
    webhookId: string;
    sessionId: string;
    agentSessionId?: string | null;
    sinceMs: number;
    excludeDeliveryId?: string | null;
  },
): number {
  const sessionClause = opts.agentSessionId
    ? '(session_id = ? OR agent_session_id = ?)'
    : 'session_id = ?';
  const excludeClause = opts.excludeDeliveryId ? 'AND id != ?' : '';
  const params: unknown[] = [opts.webhookId, opts.sinceMs, opts.sessionId];
  if (opts.agentSessionId) params.push(opts.agentSessionId);
  if (opts.excludeDeliveryId) params.push(opts.excludeDeliveryId);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM webhook_deliveries
        WHERE webhook_id = ?
          AND routed_to_pushing_session = 1
          AND event_type = 'Failed'
          AND received_at >= ?
          AND NOT ${NOISE_DELIVERY}
          AND ${sessionClause}
          ${excludeClause}`,
    )
    .get(...params) as { n: number };
  return row.n;
}

/**
 * PA-301: Belt-and-suspenders global chain cap counting recent auto-routed CI
 * failures for one webhook + subject key (repo:workflow or planKey) in a rolling window.
 */
export function countRecentChainPushRoutedFailures(
  db: Db,
  opts: {
    webhookId: string;
    issueKey: string;
    sinceMs: number;
    excludeDeliveryId?: string | null;
  },
): number {
  const excludeClause = opts.excludeDeliveryId ? 'AND id != ?' : '';
  const params: unknown[] = [opts.webhookId, opts.issueKey, opts.sinceMs];
  if (opts.excludeDeliveryId) params.push(opts.excludeDeliveryId);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM webhook_deliveries
        WHERE webhook_id = ?
          AND issue_key = ?
          AND routed_to_pushing_session = 1
          AND event_type = 'Failed'
          AND received_at >= ?
          AND NOT ${NOISE_DELIVERY}
          ${excludeClause}`,
    )
    .get(...params) as { n: number };
  return row.n;
}

/**
 * PA-301: Timestamp of the most recent non-noise `Recovered` / `Successful`
 * delivery for this webhook + session/subject, used to reset consecutive
 * auto-fix failure counts once CI recovers.
 */
export function readLastPushRoutedRecoveryAt(
  db: Db,
  opts: {
    webhookId: string;
    sessionId: string;
    agentSessionId?: string | null;
    issueKey?: string | null;
    excludeDeliveryId?: string | null;
  },
): number | null {
  const matchClauses: string[] = ['session_id = ?'];
  const params: unknown[] = [opts.webhookId, opts.sessionId];
  if (opts.agentSessionId) {
    matchClauses.push('agent_session_id = ?');
    params.push(opts.agentSessionId);
  }
  if (opts.issueKey) {
    matchClauses.push('issue_key = ?');
    params.push(opts.issueKey);
  }
  const excludeClause = opts.excludeDeliveryId ? 'AND id != ?' : '';
  if (opts.excludeDeliveryId) params.push(opts.excludeDeliveryId);
  const row = db
    .prepare(
      `SELECT MAX(received_at) AS ts
         FROM webhook_deliveries
        WHERE webhook_id = ?
          AND event_type IN ('Recovered', 'Successful')
          AND NOT ${NOISE_DELIVERY}
          AND (${matchClauses.join(' OR ')})
          ${excludeClause}`,
    )
    .get(...params) as { ts: number | null } | undefined;
  return row?.ts ?? null;
}

/**
 * PA-301: Look up whether the most recent non-noise CI state delivery for
 * `(webhookId, issueKey)` was a push-routed `Failed` delivery. Returns that
 * delivery row so a follow-up `Recovered`/`Successful` confirmation can be
 * routed back to the same pushing session, or `null` if no open push-routed
 * failure exists.
 */
export function readLastPushRoutedFailureForSubject(
  db: Db,
  webhookId: string,
  issueKey: string,
  excludeDeliveryId?: string | null,
): WebhookDeliveryRow | null {
  const excludeClause = excludeDeliveryId ? 'AND id != ?' : '';
  const params: unknown[] = excludeDeliveryId
    ? [webhookId, issueKey, excludeDeliveryId]
    : [webhookId, issueKey];
  const row = db
    .prepare(
      `SELECT *
         FROM webhook_deliveries
        WHERE webhook_id = ?
          AND issue_key = ?
          AND event_type IN ('Failed', 'Recovered', 'Successful')
          AND NOT ${NOISE_DELIVERY}
          ${excludeClause}
        ORDER BY received_at DESC
        LIMIT 1`,
    )
    .get(...params) as WebhookDeliveryRow | undefined;
  if (!row) return null;
  if (row.event_type !== 'Failed' || row.routed_to_pushing_session !== 1) {
    return null;
  }
  return row;
}

/**
 * Anything still `starting`/`running` at boot belongs to a dead server.
 *
 * Same reasoning as `markStaleCronRunsFailed`: a webhook run is always a
 * structured session, and those never survive a restart.
 */
export function markStaleWebhookDeliveriesFailed(
  db: Db,
  now = Date.now(),
  excludeIds: readonly string[] = [],
): number {
  const exclusion =
    excludeIds.length > 0 ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
  return db
    .prepare(
      `UPDATE webhook_deliveries
         SET status = 'failed',
             finished_at = COALESCE(finished_at, ?),
             error = COALESCE(error, 'The server restarted while this delivery was in progress.')
       WHERE ${OPEN_DELIVERY}
         -- PA-171: a remote run's work is on another machine and survived this
         -- restart; the service resumes waiting on it from \`remote_ref\`. One
         -- still mid-dispatch (no ref yet) did die with this server, so it fails.
         AND remote_ref IS NULL${exclusion}`,
    )
    .run(now, ...excludeIds).changes;
}

/**
 * Keep delivery history bounded, in two independent partitions per webhook.
 *
 * One budget would not work here. Unlike a cron job, a webhook receives traffic
 * it did not ask for: anyone who learns a slug can generate unlimited
 * `rejected` rows, and one Jira bulk edit generates hundreds of legitimate
 * `filtered` ones. Pruning the two classes together means either class can evict
 * the runs that actually did something, which is exactly the history worth
 * keeping.
 */
export function pruneOldWebhookDeliveries(
  db: Db,
  opts: { keepRunsPerWebhook: number; keepNoisePerWebhook: number },
): number {
  // The inner predicate is aliased to `d.` so the correlated subquery ranks
  // within the same partition it is deleting from — ranking runs against a list
  // of noise rows would keep the wrong 50.
  const prune = (negate: boolean, keep: number): number =>
    db
      .prepare(
        `DELETE FROM webhook_deliveries
          WHERE NOT ${OPEN_DELIVERY}
            -- A queued delivery is work that has not happened yet, and it is
            -- neither open nor noise: without this it lands in the negated
            -- (real runs) partition and can be pruned out from under the
            -- queue, silently dropping work already answered with a 202.
            AND NOT ${QUEUED_DELIVERY}
            AND webhook_id IS NOT NULL
            AND ${noisePredicate('', negate)}
            AND id NOT IN (
              SELECT d.id FROM webhook_deliveries AS d
               WHERE d.webhook_id = webhook_deliveries.webhook_id
                 AND ${noisePredicate('d.', negate)}
               ORDER BY d.received_at DESC
               LIMIT ?
            )`,
      )
      .run(keep).changes;

  return prune(false, opts.keepNoisePerWebhook) + prune(true, opts.keepRunsPerWebhook);
}

/** One prompt a human sent that is waiting for a working tree (PA-11). */
export interface SessionPromptQueueRow {
  id: string;
  session_id: string;
  tree_root: string;
  text: string;
  created_at: number;
  /** PA-199 (Round 6 Nit 2): non-null ONLY when automatic boot re-activation explicitly failed for this session. */
  failed_reason?: string | null;
}

export function insertQueuedPrompt(db: Db, row: SessionPromptQueueRow): void {
  db.prepare(
    `INSERT INTO session_prompt_queue (id, session_id, tree_root, text, created_at, failed_reason)
     VALUES (@id, @session_id, @tree_root, @text, @created_at, @failed_reason)`,
  ).run({
    id: row.id,
    session_id: row.session_id,
    tree_root: row.tree_root,
    text: row.text,
    created_at: row.created_at,
    failed_reason: row.failed_reason ?? null,
  });
}

export function readQueuedPrompts(db: Db): SessionPromptQueueRow[] {
  return db
    .prepare('SELECT * FROM session_prompt_queue ORDER BY created_at ASC')
    .all() as SessionPromptQueueRow[];
}

export function readQueuedPrompt(db: Db, id: string): SessionPromptQueueRow | null {
  return (
    (db.prepare('SELECT * FROM session_prompt_queue WHERE id = ?').get(id) as
      | SessionPromptQueueRow
      | undefined) ?? null
  );
}

export function deleteQueuedPrompt(db: Db, id: string): number {
  return db.prepare('DELETE FROM session_prompt_queue WHERE id = ?').run(id).changes;
}

export function markQueuedPromptsFailed(db: Db, sessionId: string, reason: string): number {
  return db
    .prepare('UPDATE session_prompt_queue SET failed_reason = ? WHERE session_id = ?')
    .run(reason, sessionId).changes;
}

export function updateQueuedPromptTreeRoot(db: Db, id: string, treeRoot: string): number {
  return db
    .prepare('UPDATE session_prompt_queue SET tree_root = ? WHERE id = ?')
    .run(treeRoot, id).changes;
}

/**
 * PA-199 (Round 9 R9-2): atomically re-key a kept prompt row onto its
 * continuation or live-holder session and clear `failed_reason` so the row
 * remains durably persisted in SQLite until delivery is confirmed.
 */
export function rekeyQueuedPrompt(
  db: Db,
  id: string,
  target: { sessionId: string; treeRoot: string; createdAt: number },
): number {
  return db
    .prepare(
      `UPDATE session_prompt_queue
       SET session_id = ?, tree_root = ?, created_at = ?, failed_reason = NULL
       WHERE id = ?`,
    )
    .run(target.sessionId, target.treeRoot, target.createdAt, id).changes;
}

export function deleteWebhookDeliveriesFor(db: Db, webhookId: string): number {
  return db.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?').run(webhookId).changes;
}

/** Which conversations were produced by a webhook delivery, for the home screen's badge. */
export function readWebhookDeliveryConversationIds(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT agent_session_id, webhook_id FROM webhook_deliveries
        WHERE agent_session_id IS NOT NULL AND webhook_id IS NOT NULL`,
    )
    .all() as { agent_session_id: string; webhook_id: string }[];
  const map = new Map(rows.map((r) => [r.agent_session_id, r.webhook_id]));
  // PA-27: `webhook_deliveries` is pruned to the newest rows per webhook
  // (`pruneOldWebhookDeliveries`), so a long-lived `per-issue` conversation
  // whose *originating* delivery has aged out would otherwise lose its badge
  // even though the conversation is still very much the webhook's.
  // `webhook_issue_sessions` is never pruned by delivery retention — only by a
  // real agent change (PA-26) or the webhook's own deletion — so it is the
  // durable source of this link. Only fills a gap left by the map above,
  // never overrides it.
  const cached = db
    .prepare(
      `SELECT agent_session_id, webhook_id FROM webhook_issue_sessions
        WHERE agent_session_id IS NOT NULL`,
    )
    .all() as { agent_session_id: string; webhook_id: string }[];
  for (const r of cached) {
    if (!map.has(r.agent_session_id)) map.set(r.agent_session_id, r.webhook_id);
  }
  return map;
}

export function readWebhookIssueSession(
  db: Db,
  webhookId: string,
  issueKey: string,
): WebhookIssueSessionRow | null {
  return (
    (db
      .prepare('SELECT * FROM webhook_issue_sessions WHERE webhook_id = ? AND issue_key = ?')
      .get(webhookId, issueKey) as WebhookIssueSessionRow | undefined) ?? null
  );
}

/**
 * Remember which conversation and worktree an issue is being handled in.
 *
 * Upsert rather than insert-or-update in two statements: two deliveries for one
 * issue can race, and `ON CONFLICT` makes the second one an update instead of a
 * constraint error.
 */
export function upsertWebhookIssueSession(db: Db, row: WebhookIssueSessionRow): void {
  db.prepare(
    `INSERT INTO webhook_issue_sessions (
       webhook_id, issue_key, agent_session_id, session_id, planner_chat_id, agent, cwd, host_id, created_at, updated_at
     ) VALUES (
       @webhook_id, @issue_key, @agent_session_id, @session_id, @planner_chat_id, @agent, @cwd, @host_id, @created_at, @updated_at
     )
     ON CONFLICT (webhook_id, issue_key) DO UPDATE SET
       agent_session_id = COALESCE(excluded.agent_session_id, agent_session_id),
       session_id       = excluded.session_id,
       -- COALESCE so a caller that does not know the agent cannot erase a known
       -- one; the only writer that leaves it NULL would be a pre-PA-26 row's own
       -- read-modify-write, and forgetting the agent would silently re-enable
       -- resuming across an agent change.
       agent            = COALESCE(excluded.agent, agent),
       -- COALESCE, like \`agent_session_id\`: a pocket chat, once known, is the
       -- issue's conversation until the row is pruned. \`session_id\` is the one
       -- column that must be overwritable with NULL, because it is the *live*
       -- handle and a dead session has to stop looking alive.
       planner_chat_id  = COALESCE(excluded.planner_chat_id, planner_chat_id),
       cwd              = excluded.cwd,
       -- PA-171: never COALESCEd. A row whose host differs from the run's is
       -- deleted before this upsert (\`ownsConversation\`), so the host written
       -- here is always the run's own, and NULL (local) must be writable.
       host_id          = excluded.host_id,
       updated_at       = excluded.updated_at`,
  ).run({ ...row, host_id: row.host_id ?? null });
}

/**
 * Forget the conversation cached for one issue.
 *
 * PA-26: called when a delivery's agent no longer matches the cached
 * conversation's. Dropping the row rather than patching it is what keeps
 * `upsertWebhookIssueSession`'s COALESCEd `agent_session_id`/`planner_chat_id`
 * from carrying the abandoned agent's ids forward into the new conversation's
 * row.
 */
export function deleteWebhookIssueSession(db: Db, webhookId: string, issueKey: string): number {
  return db
    .prepare('DELETE FROM webhook_issue_sessions WHERE webhook_id = ? AND issue_key = ?')
    .run(webhookId, issueKey).changes;
}

/** Bound the per-issue cache. Dropping a row only costs a fresh conversation. */
export function pruneOldWebhookIssueSessions(db: Db, olderThan: number): number {
  return db.prepare('DELETE FROM webhook_issue_sessions WHERE updated_at < ?').run(olderThan)
    .changes;
}

export function insertWebhookHit(db: Db, row: WebhookHitLogRow): void {
  db.prepare(
    `INSERT INTO webhook_hit_log (id, slug, webhook_id, webhook_name, reason, received_at)
     VALUES (@id, @slug, @webhook_id, @webhook_name, @reason, @received_at)`,
  ).run(row);
}

export function readWebhookHits(db: Db, opts: { limit: number }): WebhookHitLogRow[] {
  return db
    .prepare('SELECT * FROM webhook_hit_log ORDER BY received_at DESC LIMIT ?')
    .all(opts.limit) as WebhookHitLogRow[];
}

/** Every row here is noise by definition, so one global "keep newest N" prune. */
export function pruneOldWebhookHits(db: Db, keep: number): number {
  return db
    .prepare(
      `DELETE FROM webhook_hit_log
        WHERE id NOT IN (SELECT id FROM webhook_hit_log ORDER BY received_at DESC LIMIT ?)`,
    )
    .run(keep).changes;
}

/** PA-170: one cached automatic project/plan → workspace route entry. */
export interface WebhookRouteCacheRow {
  webhook_id: string;
  route_key: string;
  host_id: string | null;
  cwd: string;
  source: string;
  confidence: string;
  evidence: string;
  detected_at: number;
  confirmed_at: number | null;
  confirmed_by: string | null;
  git_remote: string | null;
  dismissed_at: number | null;
}

export function readWebhookRouteCache(db: Db, webhookId: string): WebhookRouteCacheRow[] {
  return db
    .prepare('SELECT * FROM webhook_route_cache WHERE webhook_id = ? ORDER BY route_key ASC')
    .all(webhookId) as WebhookRouteCacheRow[];
}

export function readAllWebhookRouteCache(db: Db): WebhookRouteCacheRow[] {
  return db
    .prepare('SELECT * FROM webhook_route_cache ORDER BY webhook_id ASC, route_key ASC')
    .all() as WebhookRouteCacheRow[];
}

export function readWebhookRouteCacheEntry(
  db: Db,
  webhookId: string,
  routeKey: string,
): WebhookRouteCacheRow | null {
  return (
    (db
      .prepare('SELECT * FROM webhook_route_cache WHERE webhook_id = ? AND route_key = ?')
      .get(webhookId, routeKey) as WebhookRouteCacheRow | undefined) ?? null
  );
}

/**
 * Upsert one detected route cache entry.
 *
 * If an existing row for `(webhook_id, route_key)` is already confirmed for the
 * *same* `cwd` and `host_id`, preserve `confirmed_at`/`confirmed_by` unless the
 * caller explicitly overrides them; if the detected `cwd` changed, reset
 * confirmation unless explicitly confirmed on this write. Likewise, preserve
 * `dismissed_at` if re-detecting the exact same `cwd` unless `preserveDismissed`
 * is false.
 */
export function upsertWebhookRouteCacheEntry(
  db: Db,
  row: WebhookRouteCacheRow,
  opts?: { preserveDismissed?: boolean },
): void {
  const existing = readWebhookRouteCacheEntry(db, row.webhook_id, row.route_key);
  const sameTarget =
    existing !== null && existing.cwd === row.cwd && (existing.host_id ?? null) === (row.host_id ?? null);
  const confirmedAt =
    row.confirmed_at !== null
      ? row.confirmed_at
      : sameTarget
        ? existing.confirmed_at
        : null;
  const confirmedBy =
    row.confirmed_by !== null
      ? row.confirmed_by
      : sameTarget
        ? existing.confirmed_by
        : null;
  const dismissedAt =
    row.dismissed_at !== null
      ? row.dismissed_at
      : opts?.preserveDismissed !== false && sameTarget
        ? existing.dismissed_at
        : null;

  db.prepare(
    `INSERT INTO webhook_route_cache (
       webhook_id, route_key, host_id, cwd, source, confidence, evidence,
       detected_at, confirmed_at, confirmed_by, git_remote, dismissed_at
     ) VALUES (
       @webhook_id, @route_key, @host_id, @cwd, @source, @confidence, @evidence,
       @detected_at, @confirmed_at, @confirmed_by, @git_remote, @dismissed_at
     )
     ON CONFLICT (webhook_id, route_key) DO UPDATE SET
       host_id      = excluded.host_id,
       cwd          = excluded.cwd,
       source       = excluded.source,
       confidence   = excluded.confidence,
       evidence     = excluded.evidence,
       detected_at  = excluded.detected_at,
       confirmed_at = excluded.confirmed_at,
       confirmed_by = excluded.confirmed_by,
       git_remote   = excluded.git_remote,
       dismissed_at = excluded.dismissed_at`,
  ).run({
    ...row,
    confirmed_at: confirmedAt,
    confirmed_by: confirmedBy,
    dismissed_at: dismissedAt,
  });
}

export function confirmWebhookRouteCacheEntry(
  db: Db,
  webhookId: string,
  routeKey: string,
  opts: { cwd?: string; confirmedBy: string; confirmedAt?: number; gitRemote?: string | null },
): WebhookRouteCacheRow | null {
  const existing = readWebhookRouteCacheEntry(db, webhookId, routeKey);
  if (!existing) return null;
  const now = opts.confirmedAt ?? Date.now();
  const nextCwd = opts.cwd ?? existing.cwd;
  const nextGitRemote = opts.gitRemote !== undefined ? opts.gitRemote : existing.git_remote;
  db.prepare(
    `UPDATE webhook_route_cache
        SET cwd = ?,
            git_remote = ?,
            confirmed_at = ?,
            confirmed_by = ?,
            dismissed_at = NULL
      WHERE webhook_id = ? AND route_key = ?`,
  ).run(nextCwd, nextGitRemote, now, opts.confirmedBy, webhookId, routeKey);
  return readWebhookRouteCacheEntry(db, webhookId, routeKey);
}

export function dismissWebhookRouteCacheEntry(
  db: Db,
  webhookId: string,
  routeKey: string,
  dismissedAt = Date.now(),
): WebhookRouteCacheRow | null {
  const existing = readWebhookRouteCacheEntry(db, webhookId, routeKey);
  if (!existing) return null;
  db.prepare(
    `UPDATE webhook_route_cache
        SET dismissed_at = ?,
            confirmed_at = NULL,
            confirmed_by = NULL
      WHERE webhook_id = ? AND route_key = ?`,
  ).run(dismissedAt, webhookId, routeKey);
  return readWebhookRouteCacheEntry(db, webhookId, routeKey);
}

export function deleteWebhookRouteCacheEntry(
  db: Db,
  webhookId: string,
  routeKey: string,
): boolean {
  return (
    db
      .prepare('DELETE FROM webhook_route_cache WHERE webhook_id = ? AND route_key = ?')
      .run(webhookId, routeKey).changes > 0
  );
}

export function deleteAllWebhookRouteCacheForWebhook(db: Db, webhookId: string): number {
  return db.prepare('DELETE FROM webhook_route_cache WHERE webhook_id = ?').run(webhookId).changes;
}

/** Keep the session table from growing forever on a long-lived install. */
export function pruneOldSessions(db: Db, keep: number): number {
  return db
    .prepare(
      `DELETE FROM sessions
        WHERE status NOT IN ('starting', 'running')
          -- PA-199: never prune a session whose interrupted turn is pending
          -- re-activation at boot.
          AND id NOT IN (SELECT target_id FROM active_turns WHERE kind = 'session')
          AND id NOT IN (
            SELECT id FROM sessions ORDER BY created_at DESC LIMIT ?
          )`,
    )
    .run(keep).changes;
}

export interface NoteVaultSyncRow {
  vault_id: string;
  paused: number;
  interval_seconds: number;
  state: string;
  last_sync_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  ahead: number;
  behind: number;
  dirty_count: number;
  remote_name: string | null;
  upstream_ref: string | null;
  conflict_json: string | null;
  updated_at: number;
}

export function readNoteVaultSync(db: Db, vaultId: string): NoteVaultSyncRow | null {
  const row = db
    .prepare('SELECT * FROM note_vault_sync WHERE vault_id = ?')
    .get(vaultId) as NoteVaultSyncRow | undefined;
  return row ?? null;
}

export function upsertNoteVaultSync(db: Db, row: NoteVaultSyncRow): void {
  db.prepare(
    `INSERT INTO note_vault_sync (
      vault_id, paused, interval_seconds, state, last_sync_at, last_attempt_at,
      last_error, ahead, behind, dirty_count, remote_name, upstream_ref,
      conflict_json, updated_at
    ) VALUES (
      @vault_id, @paused, @interval_seconds, @state, @last_sync_at, @last_attempt_at,
      @last_error, @ahead, @behind, @dirty_count, @remote_name, @upstream_ref,
      @conflict_json, @updated_at
    )
    ON CONFLICT(vault_id) DO UPDATE SET
      paused = excluded.paused,
      interval_seconds = excluded.interval_seconds,
      state = excluded.state,
      last_sync_at = excluded.last_sync_at,
      last_attempt_at = excluded.last_attempt_at,
      last_error = excluded.last_error,
      ahead = excluded.ahead,
      behind = excluded.behind,
      dirty_count = excluded.dirty_count,
      remote_name = excluded.remote_name,
      upstream_ref = excluded.upstream_ref,
      conflict_json = excluded.conflict_json,
      updated_at = excluded.updated_at`,
  ).run(row);
}

export function updateNoteVaultSyncSettings(
  db: Db,
  vaultId: string,
  patch: { paused?: boolean; intervalSeconds?: number },
  now = Date.now(),
): NoteVaultSyncRow {
  const existing = readNoteVaultSync(db, vaultId);
  const paused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : (existing?.paused ?? 0);
  const intervalSeconds =
    patch.intervalSeconds !== undefined
      ? patch.intervalSeconds
      : (existing?.interval_seconds ?? 300);
  let state = existing?.state ?? 'idle';
  if (state !== 'conflict' && state !== 'syncing' && state !== 'no_remote') {
    if (paused === 1) {
      state = 'paused';
    } else if (state === 'paused') {
      state = existing?.last_error ? 'error' : 'idle';
    }
  }
  const next: NoteVaultSyncRow = {
    vault_id: vaultId,
    paused,
    interval_seconds: intervalSeconds,
    state,
    last_sync_at: existing?.last_sync_at ?? null,
    last_attempt_at: existing?.last_attempt_at ?? null,
    last_error: existing?.last_error ?? null,
    ahead: existing?.ahead ?? 0,
    behind: existing?.behind ?? 0,
    dirty_count: existing?.dirty_count ?? 0,
    remote_name: existing?.remote_name ?? null,
    upstream_ref: existing?.upstream_ref ?? null,
    conflict_json: existing?.conflict_json ?? null,
    updated_at: now,
  };
  upsertNoteVaultSync(db, next);
  return next;
}

export interface NoteCaptureRow {
  vault_id: string;
  capture_id: string;
  request_fingerprint: string | null;
  target: string;
  rel_path: string;
  created_locally: number;
  prev_content_sha256: string | null;
  next_content_sha256: string;
  capture_block_json: string | null;
  response_json: string;
  created_at: number;
}

const NOTE_CAPTURES_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const NOTE_CAPTURES_MAX_PER_VAULT = 500;

export function readNoteCapture(db: Db, vaultId: string, captureId: string): NoteCaptureRow | null {
  const row = db
    .prepare('SELECT * FROM note_captures WHERE vault_id = ? AND capture_id = ?')
    .get(vaultId, captureId) as NoteCaptureRow | undefined;
  return row ?? null;
}

/**
 * PA-195 (Notes 8): Enforces the bounded retention window on `note_captures`
 * (7 days max age and 500 rows max per vault) so capture text and expanded
 * template prefixes do not linger indefinitely when a vault stops capturing.
 * Called on insert, on database open (boot), and periodically on the sync sweep.
 */
export function pruneNoteCaptures(db: Db, now = Date.now(), vaultId?: string): number {
  const cutoff = now - NOTE_CAPTURES_RETENTION_MS;
  if (vaultId !== undefined) {
    const info = db
      .prepare(
        `DELETE FROM note_captures
          WHERE vault_id = ?
            AND (
              created_at < ?
              OR capture_id NOT IN (
                SELECT capture_id FROM note_captures
                 WHERE vault_id = ?
                 ORDER BY created_at DESC
                 LIMIT ?
              )
            )`,
      )
      .run(vaultId, cutoff, vaultId, NOTE_CAPTURES_MAX_PER_VAULT);
    return info.changes;
  }

  let deleted = db
    .prepare('DELETE FROM note_captures WHERE created_at < ?')
    .run(cutoff).changes;

  const overCapVaults = db
    .prepare(
      `SELECT vault_id FROM note_captures
        GROUP BY vault_id
       HAVING COUNT(*) > ?`,
    )
    .all(NOTE_CAPTURES_MAX_PER_VAULT) as Array<{ vault_id: string }>;
  for (const row of overCapVaults) {
    deleted += db
      .prepare(
        `DELETE FROM note_captures
          WHERE vault_id = ?
            AND capture_id NOT IN (
              SELECT capture_id FROM note_captures
               WHERE vault_id = ?
               ORDER BY created_at DESC
               LIMIT ?
            )`,
      )
      .run(row.vault_id, row.vault_id, NOTE_CAPTURES_MAX_PER_VAULT).changes;
  }
  return deleted;
}

export function insertNoteCapture(db: Db, row: NoteCaptureRow): void {
  db.prepare(
    `INSERT OR REPLACE INTO note_captures (
      vault_id, capture_id, request_fingerprint, target, rel_path, created_locally,
      prev_content_sha256, next_content_sha256, capture_block_json,
      response_json, created_at
    ) VALUES (
      @vault_id, @capture_id, @request_fingerprint, @target, @rel_path, @created_locally,
      @prev_content_sha256, @next_content_sha256, @capture_block_json,
      @response_json, @created_at
    )`,
  ).run(row);

  // Best-effort bounded retention per vault so idempotency history stays small.
  pruneNoteCaptures(db, row.created_at, row.vault_id);
}

export function listDailyNoteCapturesForPath(
  db: Db,
  vaultId: string,
  relPath: string,
  limit = 64,
): NoteCaptureRow[] {
  return db
    .prepare(
      `SELECT * FROM note_captures
        WHERE vault_id = ? AND rel_path = ? AND target = 'daily' AND capture_block_json IS NOT NULL
        ORDER BY created_at DESC
        LIMIT ?`,
    )
    .all(vaultId, relPath, limit) as NoteCaptureRow[];
}

export interface NoteFeedSeenRow {
  vault_id: string;
  source_id: string;
  item_key: string;
  title: string;
  url: string;
  seen_at: number;
}

export const NOTE_FEED_SEEN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const NOTE_FEED_SEEN_MAX_PER_VAULT = 5_000;

/**
 * PA-331 (Notes Knowledge Studio, Phase 5): Enforces the bounded retention
 * window on `note_feed_seen` (90 days max age and 5,000 rows max per vault)
 * on insert, on database open (boot), and periodically during sweeps.
 */
export function pruneNoteFeedSeen(db: Db, now = Date.now(), vaultId?: string): number {
  const cutoff = now - NOTE_FEED_SEEN_RETENTION_MS;
  if (vaultId !== undefined) {
    const info = db
      .prepare(
        `DELETE FROM note_feed_seen
          WHERE vault_id = ?
            AND (
              seen_at < ?
              OR rowid NOT IN (
                SELECT rowid FROM note_feed_seen
                 WHERE vault_id = ?
                 ORDER BY seen_at DESC, rowid DESC
                 LIMIT ?
              )
            )`,
      )
      .run(vaultId, cutoff, vaultId, NOTE_FEED_SEEN_MAX_PER_VAULT);
    return info.changes;
  }

  let deleted = db
    .prepare('DELETE FROM note_feed_seen WHERE seen_at < ?')
    .run(cutoff).changes;

  const overCapVaults = db
    .prepare(
      `SELECT vault_id FROM note_feed_seen
        GROUP BY vault_id
       HAVING COUNT(*) > ?`,
    )
    .all(NOTE_FEED_SEEN_MAX_PER_VAULT) as Array<{ vault_id: string }>;
  for (const row of overCapVaults) {
    deleted += db
      .prepare(
        `DELETE FROM note_feed_seen
          WHERE vault_id = ?
            AND rowid NOT IN (
              SELECT rowid FROM note_feed_seen
               WHERE vault_id = ?
               ORDER BY seen_at DESC, rowid DESC
               LIMIT ?
            )`,
      )
      .run(row.vault_id, row.vault_id, NOTE_FEED_SEEN_MAX_PER_VAULT).changes;
  }
  return deleted;
}

export function upsertNoteFeedSeen(
  db: Db,
  rows: readonly NoteFeedSeenRow[],
  now?: number,
): number {
  if (rows.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO note_feed_seen (
      vault_id, source_id, item_key, title, url, seen_at
    ) VALUES (
      @vault_id, @source_id, @item_key, @title, @url, @seen_at
    )
    ON CONFLICT (vault_id, source_id, item_key) DO UPDATE SET
      title = excluded.title,
      url = excluded.url,
      seen_at = excluded.seen_at`,
  );
  const runBatch = db.transaction((batch: readonly NoteFeedSeenRow[]) => {
    const maxSeenByVault = new Map<string, number>();
    let upserted = 0;
    for (const row of batch) {
      stmt.run(row);
      upserted++;
      const prev = maxSeenByVault.get(row.vault_id);
      if (prev === undefined || row.seen_at > prev) {
        maxSeenByVault.set(row.vault_id, row.seen_at);
      }
    }
    for (const [vaultId, maxSeenAt] of maxSeenByVault.entries()) {
      pruneNoteFeedSeen(db, now ?? maxSeenAt, vaultId);
    }
    return upserted;
  });
  return runBatch(rows);
}

export function listNoteFeedSeenForVault(db: Db, vaultId: string): NoteFeedSeenRow[] {
  return db
    .prepare(
      `SELECT vault_id, source_id, item_key, title, url, seen_at
         FROM note_feed_seen
        WHERE vault_id = ?
        ORDER BY seen_at DESC, rowid DESC`,
    )
    .all(vaultId) as NoteFeedSeenRow[];
}

export type NoteImportItemStatusValue =
  | 'pending'
  | 'approved'
  | 'imported'
  | 'skipped'
  | 'deleted_upstream';

export interface NoteImportItemRow {
  id: string;
  vault_id: string;
  source_id: string;
  external_id: string;
  canonical_url: string;
  collection_name: string;
  item_type: string;
  title: string;
  author: string;
  voteup_count: number | null;
  published_at: string | null;
  excerpt: string;
  raw_html: string | null;
  outbound_urls_json: string;
  status: NoteImportItemStatusValue;
  proposed_category: string | null;
  chosen_category: string | null;
  confidence: number | null;
  reason: string | null;
  landed_path: string | null;
  needs_refetch: number;
  created_at: number;
  updated_at: number;
}

export interface NoteImportCursorRow {
  vault_id: string;
  source_id: string;
  backfill_next_url: string | null;
  backfill_completed: number;
  incremental_next_url: string | null;
  incremental_pending: number;
  source_url: string | null;
  last_sync_at: number | null;
  last_sync_mode: 'incremental' | 'backfill' | null;
  auth_required: number;
  last_error: string | null;
}

// ---- PA-199: Durable turns, mailbox, timers, watches & session continuation ----

export type ActiveTurnKind = 'session' | 'planner_chat';
export type ActiveTurnOrigin = 'human' | 'webhook' | 'cron' | 'mcp' | 'subagent' | 'telegram';
export type ActiveTurnParkedKind = 'approval' | 'question' | 'browser_help';

export interface ActiveTurnRow {
  kind: ActiveTurnKind;
  target_id: string;
  origin: ActiveTurnOrigin;
  parent_chat_id: string | null;
  webhook_delivery_id: string | null;
  cron_run_id: string | null;
  started_at: number;
  attempts: number;
  is_wake: number;
  parked_kind: ActiveTurnParkedKind | null;
  background_commands_json: string | null;
}

export function isHumanTurnOrigin(origin: ActiveTurnOrigin): boolean {
  return origin === 'human' || origin === 'telegram';
}

export function readSessionRow(db: Db, id: string): SessionRow | null {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  return row ?? null;
}

export function upsertActiveTurn(
  db: Db,
  row: {
    kind: ActiveTurnKind;
    target_id: string;
    origin: ActiveTurnOrigin;
    parent_chat_id?: string | null;
    webhook_delivery_id?: string | null;
    cron_run_id?: string | null;
    started_at?: number;
    attempts?: number;
    is_wake?: number;
    parked_kind?: ActiveTurnParkedKind | null;
    background_commands_json?: string | null;
  },
): void {
  const existing = readActiveTurn(db, row.kind, row.target_id);
  const attempts = row.attempts ?? 0;
  let startedAt = row.started_at ?? Date.now();
  // Ensure a fresh turn replacing an older row (e.g. a human starting a live
  // turn while a spaced boot row is still queued) always has a distinct,
  // strictly newer `started_at` even within the same millisecond.
  if (row.attempts === undefined && existing && startedAt <= existing.started_at) {
    startedAt = existing.started_at + 1;
  }
  db.prepare(
    `INSERT INTO active_turns (
       kind, target_id, origin, parent_chat_id, webhook_delivery_id, cron_run_id,
       started_at, attempts, is_wake, parked_kind, background_commands_json
     ) VALUES (
       @kind, @target_id, @origin, @parent_chat_id, @webhook_delivery_id, @cron_run_id,
       @started_at, @attempts, @is_wake, @parked_kind, @background_commands_json
     )
     ON CONFLICT (kind, target_id) DO UPDATE SET
       origin = excluded.origin,
       parent_chat_id = excluded.parent_chat_id,
       webhook_delivery_id = excluded.webhook_delivery_id,
       cron_run_id = excluded.cron_run_id,
       started_at = excluded.started_at,
       attempts = excluded.attempts,
       is_wake = excluded.is_wake,
       parked_kind = excluded.parked_kind,
       background_commands_json = excluded.background_commands_json`,
  ).run({
    kind: row.kind,
    target_id: row.target_id,
    origin: row.origin,
    parent_chat_id: row.parent_chat_id ?? null,
    webhook_delivery_id: row.webhook_delivery_id ?? null,
    cron_run_id: row.cron_run_id ?? null,
    started_at: startedAt,
    attempts,
    is_wake: row.is_wake ?? 0,
    parked_kind: row.parked_kind ?? null,
    background_commands_json: row.background_commands_json ?? null,
  });
}

export function readActiveTurn(db: Db, kind: ActiveTurnKind, targetId: string): ActiveTurnRow | null {
  const row = db
    .prepare('SELECT * FROM active_turns WHERE kind = ? AND target_id = ?')
    .get(kind, targetId) as ActiveTurnRow | undefined;
  return row ?? null;
}

export function readAllActiveTurns(db: Db): ActiveTurnRow[] {
  return db
    .prepare('SELECT * FROM active_turns ORDER BY started_at ASC, target_id ASC')
    .all() as ActiveTurnRow[];
}

export function deleteActiveTurn(db: Db, kind: ActiveTurnKind, targetId: string): boolean {
  return (
    db.prepare('DELETE FROM active_turns WHERE kind = ? AND target_id = ?').run(kind, targetId)
      .changes > 0
  );
}

export function deleteActiveTurnIfStartedAt(
  db: Db,
  kind: ActiveTurnKind,
  targetId: string,
  startedAt: number,
): boolean {
  return (
    db
      .prepare('DELETE FROM active_turns WHERE kind = ? AND target_id = ? AND started_at = ?')
      .run(kind, targetId, startedAt).changes > 0
  );
}

export function updateActiveTurnParkedKind(
  db: Db,
  kind: ActiveTurnKind,
  targetId: string,
  parkedKind: ActiveTurnParkedKind | null,
): void {
  db.prepare('UPDATE active_turns SET parked_kind = ? WHERE kind = ? AND target_id = ?').run(
    parkedKind,
    kind,
    targetId,
  );
}

export function updateActiveTurnBackgroundCommands(
  db: Db,
  kind: ActiveTurnKind,
  targetId: string,
  backgroundCommandsJson: string | null,
): void {
  db.prepare(
    'UPDATE active_turns SET background_commands_json = ? WHERE kind = ? AND target_id = ?',
  ).run(backgroundCommandsJson, kind, targetId);
}

export function incrementActiveTurnAttempts(
  db: Db,
  kind: ActiveTurnKind,
  targetId: string,
  expectedStartedAt?: number,
): number | null {
  const result =
    expectedStartedAt !== undefined
      ? db
          .prepare(
            'UPDATE active_turns SET attempts = attempts + 1, parked_kind = NULL, background_commands_json = NULL WHERE kind = ? AND target_id = ? AND started_at = ?',
          )
          .run(kind, targetId, expectedStartedAt)
      : db
          .prepare(
            'UPDATE active_turns SET attempts = attempts + 1, parked_kind = NULL, background_commands_json = NULL WHERE kind = ? AND target_id = ?',
          )
          .run(kind, targetId);
  if (result.changes === 0) return null;
  const row = readActiveTurn(db, kind, targetId);
  return row?.attempts ?? null;
}

/**
 * PA-199 (Round 5 B4): roll back an attempt increment if admission raced
 * (`too_many_sessions`) so waiting for a free slot never counts against the
 * crash-loop cap.
 */
export function rollbackActiveTurnAttempt(
  db: Db,
  kind: ActiveTurnKind,
  targetId: string,
  expectedStartedAt: number,
  parkedKind: ActiveTurnParkedKind | null,
  backgroundCommandsJson: string | null,
): void {
  db.prepare(
    `UPDATE active_turns
        SET attempts = MAX(0, attempts - 1),
            parked_kind = ?,
            background_commands_json = ?
      WHERE kind = ? AND target_id = ? AND started_at = ?`,
  ).run(parkedKind, backgroundCommandsJson, kind, targetId, expectedStartedAt);
}

export interface PlannerMailboxRow {
  id: string;
  chat_id: string;
  subagent_id: string;
  kind: 'coding_agent' | 'pocket_agent' | 'timer' | 'jira_event';
  status: string;
  summary: string;
  claimed_by_turn_id: string | null;
  created_at: number;
}

export function insertPlannerMailboxMessage(
  db: Db,
  row: {
    id: string;
    chat_id: string;
    subagent_id: string;
    kind: 'coding_agent' | 'pocket_agent' | 'timer' | 'jira_event';
    status: string;
    summary: string;
    created_at?: number;
  },
): void {
  db.prepare(
    `INSERT INTO planner_mailbox (
       id, chat_id, subagent_id, kind, status, summary, claimed_by_turn_id, created_at
     ) VALUES (@id, @chat_id, @subagent_id, @kind, @status, @summary, NULL, @created_at)`,
  ).run({
    id: row.id,
    chat_id: row.chat_id,
    subagent_id: row.subagent_id,
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    created_at: row.created_at ?? Date.now(),
  });
}

export function readUnclaimedPlannerMailbox(db: Db, chatId: string): PlannerMailboxRow[] {
  return db
    .prepare(
      `SELECT * FROM planner_mailbox
        WHERE chat_id = ? AND claimed_by_turn_id IS NULL
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(chatId) as PlannerMailboxRow[];
}

export function readAllPlannerMailboxForChat(db: Db, chatId: string): PlannerMailboxRow[] {
  return db
    .prepare('SELECT * FROM planner_mailbox WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(chatId) as PlannerMailboxRow[];
}

export function readChatIdsWithUnclaimedMailbox(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT chat_id FROM planner_mailbox
        WHERE claimed_by_turn_id IS NULL
        ORDER BY chat_id`,
    )
    .all() as { chat_id: string }[];
  return rows.map((r) => r.chat_id);
}

export function claimPlannerMailboxRows(
  db: Db,
  chatId: string,
  rowIds: readonly string[],
  turnId: string,
): void {
  if (rowIds.length === 0) return;
  const placeholders = rowIds.map(() => '?').join(',');
  db.prepare(
    `UPDATE planner_mailbox
        SET claimed_by_turn_id = ?
      WHERE chat_id = ? AND id IN (${placeholders})`,
  ).run(turnId, chatId, ...rowIds);
}

export function unclaimPlannerMailboxByTurn(db: Db, chatId: string, turnId: string): void {
  db.prepare(
    'UPDATE planner_mailbox SET claimed_by_turn_id = NULL WHERE chat_id = ? AND claimed_by_turn_id = ?',
  ).run(chatId, turnId);
}

export function unclaimAllPlannerMailbox(db: Db): void {
  db.prepare('UPDATE planner_mailbox SET claimed_by_turn_id = NULL WHERE claimed_by_turn_id IS NOT NULL').run();
}

export function deletePlannerMailboxTimerMessages(db: Db, chatId: string): number {
  return db
    .prepare("DELETE FROM planner_mailbox WHERE chat_id = ? AND kind = 'timer'")
    .run(chatId).changes;
}

export function deletePlannerMailboxForChat(db: Db, chatId: string): number {
  return db.prepare('DELETE FROM planner_mailbox WHERE chat_id = ?').run(chatId).changes;
}

export function deleteAllPlannerMailbox(db: Db): number {
  return db.prepare('DELETE FROM planner_mailbox').run().changes;
}

/**
 * PA-199 #4: commit mailbox consumption in the same transaction that removes
 * the planner chat's `active_turns` row on turn completion. If the server dies
 * before this commits, the rows remain in `planner_mailbox` and are re-delivered
 * when the chat resumes.
 */
export function completePlannerTurnAndCommitMailbox(
  db: Db,
  chatId: string,
  turnId: string | null,
): void {
  const tx = db.transaction(() => {
    deleteActiveTurn(db, 'planner_chat', chatId);
    if (turnId) {
      db.prepare(
        'DELETE FROM planner_mailbox WHERE chat_id = ? AND claimed_by_turn_id = ?',
      ).run(chatId, turnId);
    }
  });
  tx();
}

export interface PlannerTimerRow {
  chat_id: string;
  due_at: number;
  delay_seconds: number;
  created_at: number;
}

export function upsertPlannerTimer(
  db: Db,
  row: { chat_id: string; due_at: number; delay_seconds: number; created_at?: number },
): void {
  db.prepare(
    `INSERT INTO planner_timers (chat_id, due_at, delay_seconds, created_at)
     VALUES (@chat_id, @due_at, @delay_seconds, @created_at)
     ON CONFLICT (chat_id) DO UPDATE SET
       due_at = excluded.due_at,
       delay_seconds = excluded.delay_seconds,
       created_at = excluded.created_at`,
  ).run({
    chat_id: row.chat_id,
    due_at: row.due_at,
    delay_seconds: row.delay_seconds,
    created_at: row.created_at ?? Date.now(),
  });
}

export function readAllPlannerTimers(db: Db): PlannerTimerRow[] {
  return db.prepare('SELECT * FROM planner_timers ORDER BY due_at ASC').all() as PlannerTimerRow[];
}

export function readPlannerTimer(db: Db, chatId: string): PlannerTimerRow | null {
  const row = db
    .prepare('SELECT * FROM planner_timers WHERE chat_id = ?')
    .get(chatId) as PlannerTimerRow | undefined;
  return row ?? null;
}

export function deletePlannerTimer(db: Db, chatId: string): boolean {
  return db.prepare('DELETE FROM planner_timers WHERE chat_id = ?').run(chatId).changes > 0;
}

export function deleteAllPlannerTimers(db: Db): number {
  return db.prepare('DELETE FROM planner_timers').run().changes;
}

export interface PlannerSubagentWatchRow {
  kind: 'coding_agent' | 'pocket_agent';
  subagent_id: string;
  parent_chat_id: string;
  created_at: number;
}

export function upsertSubagentWatch(
  db: Db,
  row: {
    kind: 'coding_agent' | 'pocket_agent';
    subagent_id: string;
    parent_chat_id: string;
    created_at?: number;
  },
): void {
  db.prepare(
    `INSERT INTO planner_subagent_watches (kind, subagent_id, parent_chat_id, created_at)
     VALUES (@kind, @subagent_id, @parent_chat_id, @created_at)
     ON CONFLICT (kind, subagent_id) DO UPDATE SET
       parent_chat_id = excluded.parent_chat_id,
       created_at = excluded.created_at`,
  ).run({
    kind: row.kind,
    subagent_id: row.subagent_id,
    parent_chat_id: row.parent_chat_id,
    created_at: row.created_at ?? Date.now(),
  });
}

export function readAllSubagentWatches(db: Db): PlannerSubagentWatchRow[] {
  return db
    .prepare('SELECT * FROM planner_subagent_watches ORDER BY created_at ASC')
    .all() as PlannerSubagentWatchRow[];
}

export function readSubagentWatchesForParent(
  db: Db,
  parentChatId: string,
): PlannerSubagentWatchRow[] {
  return db
    .prepare('SELECT * FROM planner_subagent_watches WHERE parent_chat_id = ? ORDER BY created_at ASC')
    .all(parentChatId) as PlannerSubagentWatchRow[];
}

export function countSubagentWatchesForParent(db: Db, parentChatId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM planner_subagent_watches WHERE parent_chat_id = ?')
    .get(parentChatId) as { count: number } | undefined;
  return row?.count ?? 0;
}

export function deleteSubagentWatch(
  db: Db,
  kind: 'coding_agent' | 'pocket_agent',
  subagentId: string,
): boolean {
  return (
    db
      .prepare('DELETE FROM planner_subagent_watches WHERE kind = ? AND subagent_id = ?')
      .run(kind, subagentId).changes > 0
  );
}

export function deleteSubagentWatchesForParent(db: Db, parentChatId: string): number {
  return db
    .prepare('DELETE FROM planner_subagent_watches WHERE parent_chat_id = ?')
    .run(parentChatId).changes;
}

export function deleteAllSubagentWatches(db: Db): number {
  return db.prepare('DELETE FROM planner_subagent_watches').run().changes;
}

/**
 * Atomically clear a subagent watch and enqueue its completion outcome into the
 * parent chat's durable mailbox. Returns `true` only if the watch existed and
 * was delivered (preventing duplicate delivery on concurrent events/restarts).
 */
export function deliverSubagentWatchToMailbox(
  db: Db,
  args: {
    kind: 'coding_agent' | 'pocket_agent';
    subagentId: string;
    parentChatId: string;
    status: string;
    summary: string;
    messageId: string;
    createdAt?: number;
  },
): boolean {
  let delivered = false;
  const tx = db.transaction(() => {
    const deleted = db
      .prepare(
        'DELETE FROM planner_subagent_watches WHERE kind = ? AND subagent_id = ? AND parent_chat_id = ?',
      )
      .run(args.kind, args.subagentId, args.parentChatId).changes;
    if (deleted === 0) return;
    const parentExists = db
      .prepare('SELECT 1 FROM planner_chats WHERE id = ? AND deleted_at IS NULL')
      .get(args.parentChatId);
    if (!parentExists) return;
    insertPlannerMailboxMessage(db, {
      id: args.messageId,
      chat_id: args.parentChatId,
      subagent_id: args.subagentId,
      kind: args.kind,
      status: args.status,
      summary: args.summary,
      created_at: args.createdAt ?? Date.now(),
    });
    delivered = true;
  });
  tx();
  return delivered;
}

// ---------------------------------------------------------------------------
// PA-198: Single-ticket review-loop orchestration ledger (`review_loops`)
// ---------------------------------------------------------------------------

export type ReviewLoopDbState =
  | 'running'
  | 'awaiting_worker'
  | 'awaiting_reviewer'
  | 'completed'
  | 'max_rounds_reached'
  | 'reviewer_modified_tree'
  | 'failed';

export interface ReviewLoopRow {
  id: string;
  webhook_id: string;
  issue_key: string;
  orchestrator_chat_id: string;
  worktree_cwd: string;
  worker_session_id: string | null;
  worker_agent_session_id: string | null;
  worker_agent: string;
  worker_model: string | null;
  reviewer_session_id: string | null;
  reviewer_agent: string | null;
  reviewer_model: string | null;
  round: number;
  max_rounds: number;
  actions_used: number;
  max_actions: number;
  state: ReviewLoopDbState;
  last_reviewer_family: string | null;
  last_review_verdict: 'approved' | 'changes_requested' | null;
  max_rounds_hit: number;
  workers_skip_permissions: number;
  reviewer_baseline_head: string | null;
  reviewer_baseline_status: string | null;
  reviewer_baseline_refs: string | null;
  current_labels_json: string | null;
  bot_comment_ids_json: string | null;
  failed_reviewers_json?: string | null;
  jira_transitioned_in_review: number;
  jira_removed_agent_ready: number;
  delivery_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export const LIVE_REVIEW_LOOP_STATES: readonly ReviewLoopDbState[] = [
  'running',
  'awaiting_worker',
  'awaiting_reviewer',
];

export function isLiveReviewLoopState(state: string): boolean {
  return state === 'running' || state === 'awaiting_worker' || state === 'awaiting_reviewer';
}

export function upsertReviewLoop(db: Db, row: ReviewLoopRow): ReviewLoopRow {
  db.prepare(
    `INSERT INTO review_loops (
       id, webhook_id, issue_key, orchestrator_chat_id, worktree_cwd,
       worker_session_id, worker_agent_session_id, worker_agent, worker_model,
       reviewer_session_id, reviewer_agent, reviewer_model,
       round, max_rounds, actions_used, max_actions, state, last_reviewer_family,
       last_review_verdict, max_rounds_hit, workers_skip_permissions,
       reviewer_baseline_head, reviewer_baseline_status, reviewer_baseline_refs,
       current_labels_json, bot_comment_ids_json, failed_reviewers_json,
       jira_transitioned_in_review, jira_removed_agent_ready,
       delivery_id, error, created_at, updated_at, finished_at
     ) VALUES (
       @id, @webhook_id, @issue_key, @orchestrator_chat_id, @worktree_cwd,
       @worker_session_id, @worker_agent_session_id, @worker_agent, @worker_model,
       @reviewer_session_id, @reviewer_agent, @reviewer_model,
       @round, @max_rounds, @actions_used, @max_actions, @state, @last_reviewer_family,
       @last_review_verdict, @max_rounds_hit, @workers_skip_permissions,
       @reviewer_baseline_head, @reviewer_baseline_status, @reviewer_baseline_refs,
       @current_labels_json, @bot_comment_ids_json, @failed_reviewers_json,
       @jira_transitioned_in_review, @jira_removed_agent_ready,
       @delivery_id, @error, @created_at, @updated_at, @finished_at
     )
     ON CONFLICT (webhook_id, issue_key) DO UPDATE SET
       orchestrator_chat_id        = excluded.orchestrator_chat_id,
       worktree_cwd                = excluded.worktree_cwd,
       worker_session_id           = excluded.worker_session_id,
       worker_agent_session_id     = excluded.worker_agent_session_id,
       worker_agent                = excluded.worker_agent,
       worker_model                = excluded.worker_model,
       reviewer_session_id         = excluded.reviewer_session_id,
       reviewer_agent              = excluded.reviewer_agent,
       reviewer_model              = excluded.reviewer_model,
       round                       = excluded.round,
       max_rounds                  = excluded.max_rounds,
       actions_used                = excluded.actions_used,
       max_actions                 = excluded.max_actions,
       state                       = excluded.state,
       last_reviewer_family        = excluded.last_reviewer_family,
       last_review_verdict         = excluded.last_review_verdict,
       max_rounds_hit              = excluded.max_rounds_hit,
       workers_skip_permissions    = excluded.workers_skip_permissions,
       reviewer_baseline_head      = excluded.reviewer_baseline_head,
       reviewer_baseline_status    = excluded.reviewer_baseline_status,
       reviewer_baseline_refs      = excluded.reviewer_baseline_refs,
       current_labels_json         = excluded.current_labels_json,
       bot_comment_ids_json        = excluded.bot_comment_ids_json,
       failed_reviewers_json       = excluded.failed_reviewers_json,
       jira_transitioned_in_review = excluded.jira_transitioned_in_review,
       jira_removed_agent_ready    = excluded.jira_removed_agent_ready,
       delivery_id                 = excluded.delivery_id,
       error                    = excluded.error,
       updated_at               = excluded.updated_at,
       finished_at              = excluded.finished_at`,
  ).run({
    ...row,
    failed_reviewers_json: row.failed_reviewers_json ?? null,
  });
  return readReviewLoop(db, row.webhook_id, row.issue_key)!;
}

export function readReviewLoop(
  db: Db,
  webhookId: string,
  issueKey: string,
): ReviewLoopRow | null {
  return (
    (db
      .prepare('SELECT * FROM review_loops WHERE webhook_id = ? AND issue_key = ?')
      .get(webhookId, issueKey) as ReviewLoopRow | undefined) ?? null
  );
}

export function readReviewLoopById(db: Db, id: string): ReviewLoopRow | null {
  return (
    (db.prepare('SELECT * FROM review_loops WHERE id = ?').get(id) as ReviewLoopRow | undefined) ??
    null
  );
}

export function readReviewLoopByChatId(db: Db, chatId: string): ReviewLoopRow | null {
  return (
    (db
      .prepare('SELECT * FROM review_loops WHERE orchestrator_chat_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(chatId) as ReviewLoopRow | undefined) ?? null
  );
}

export function readReviewLoopByDeliveryId(db: Db, deliveryId: string): ReviewLoopRow | null {
  return (
    (db
      .prepare('SELECT * FROM review_loops WHERE delivery_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(deliveryId) as ReviewLoopRow | undefined) ?? null
  );
}

export function readReviewLoopsForIssue(db: Db, issueKey: string): ReviewLoopRow[] {
  return db
    .prepare('SELECT * FROM review_loops WHERE issue_key = ? ORDER BY updated_at DESC')
    .all(issueKey) as ReviewLoopRow[];
}

export function readLiveReviewLoops(db: Db): ReviewLoopRow[] {
  return db
    .prepare(
      `SELECT * FROM review_loops
        WHERE state IN ('running', 'awaiting_worker', 'awaiting_reviewer')
        ORDER BY updated_at DESC`,
    )
    .all() as ReviewLoopRow[];
}

export function readLastSettledReviewLoopAtForIssue(db: Db, issueKey: string): number | null {
  const row = db
    .prepare(
      `SELECT MAX(finished_at) AS last_at FROM review_loops
        WHERE issue_key = ? AND finished_at IS NOT NULL`,
    )
    .get(issueKey) as { last_at: number | null } | undefined;
  return row?.last_at ?? null;
}

type ReviewLoopPatch = Partial<Omit<ReviewLoopRow, 'id' | 'webhook_id' | 'issue_key' | 'created_at'>>;

export function updateReviewLoop(
  db: Db,
  id: string,
  patch: ReviewLoopPatch,
): ReviewLoopRow | null {
  const existing = readReviewLoopById(db, id);
  if (existing === null) return null;
  const keys = Object.keys(patch).filter((k) => k in patch) as (keyof ReviewLoopPatch)[];
  if (keys.length === 0) return existing;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE review_loops SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
  return readReviewLoopById(db, id);
}

export function incrementReviewLoopActions(db: Db, id: string, now = Date.now()): ReviewLoopRow | null {
  db.prepare(
    'UPDATE review_loops SET actions_used = actions_used + 1, updated_at = ? WHERE id = ?',
  ).run(now, id);
  return readReviewLoopById(db, id);
}

// ---------------------------------------------------------------------------
// PA-200: Epic orchestration ledger (`epic_orchestrations` + children)
// ---------------------------------------------------------------------------

export type EpicOrchestrationStateRow =
  | 'planning'
  | 'running'
  | 'awaiting_worker'
  | 'awaiting_reviewer'
  | 'completed'
  | 'max_rounds_reached'
  | 'reviewer_modified_tree'
  | 'failed';

export type EpicChildStateRow =
  | 'pending'
  | 'skipped_done'
  | 'skipped_agent_ready'
  | 'in_progress'
  | 'awaiting_worker'
  | 'in_review'
  | 'needs_changes'
  | 'complete'
  | 'blocked'
  | 'failed';

export type EpicChildVerdictRow = 'Complete' | 'Needs changes' | 'Not implemented';

export interface EpicOrchestrationRow {
  id: string;
  webhook_id: string;
  epic_key: string;
  orchestrator_chat_id: string;
  worktree_cwd: string;
  branch_name: string;
  base_commit: string | null;
  review_enabled: number;
  epic_link_field_id: string;
  default_worker_agent: string;
  default_worker_model: string | null;
  reviewer_session_id: string | null;
  reviewer_agent: string | null;
  reviewer_model: string | null;
  round: number;
  max_rounds: number;
  actions_used: number;
  max_actions: number;
  plan_locked: number;
  jira_verified: number;
  prefetch_mode: 'verified' | 'unverified' | 'empty' | null;
  prefetch_note: string | null;
  state: EpicOrchestrationStateRow;
  active_child_key: string | null;
  last_reviewer_family: string | null;
  last_review_verdict: 'approved' | 'changes_requested' | null;
  max_rounds_hit: number;
  workers_skip_permissions: number;
  reviewer_baseline_head: string | null;
  reviewer_baseline_status: string | null;
  reviewer_baseline_refs: string | null;
  current_labels_json: string | null;
  bot_comment_ids_json: string | null;
  reviewer_session_ids_json: string | null;
  failed_reviewers_json?: string | null;
  jira_transitioned_in_review: number;
  jira_removed_agent_ready: number;
  delivery_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export interface EpicOrchestrationChildRow {
  id: string;
  orchestration_id: string;
  child_key: string;
  ordinal: number;
  summary: string | null;
  depends_on_json: string;
  labels_json: string;
  state: EpicChildStateRow;
  worker_session_id: string | null;
  worker_agent_session_id: string | null;
  worker_agent: string | null;
  worker_model: string | null;
  last_verdict: EpicChildVerdictRow | null;
  commits_json: string;
  pending_approval: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export function isLiveEpicOrchestrationState(state: string): boolean {
  return (
    state === 'planning' ||
    state === 'running' ||
    state === 'awaiting_worker' ||
    state === 'awaiting_reviewer'
  );
}

export function upsertEpicOrchestration(
  db: Db,
  row: EpicOrchestrationRow,
): EpicOrchestrationRow {
  db.prepare(
    `INSERT INTO epic_orchestrations (
       id, webhook_id, epic_key, orchestrator_chat_id, worktree_cwd, branch_name, base_commit,
       review_enabled, epic_link_field_id, default_worker_agent, default_worker_model,
       reviewer_session_id, reviewer_agent, reviewer_model,
       round, max_rounds, actions_used, max_actions, plan_locked, jira_verified,
       prefetch_mode, prefetch_note,
       state, active_child_key, last_reviewer_family, last_review_verdict, max_rounds_hit,
       workers_skip_permissions, reviewer_baseline_head, reviewer_baseline_status, reviewer_baseline_refs,
       current_labels_json, bot_comment_ids_json, reviewer_session_ids_json, failed_reviewers_json,
       jira_transitioned_in_review, jira_removed_agent_ready,
       delivery_id, error, created_at, updated_at, finished_at
     ) VALUES (
       @id, @webhook_id, @epic_key, @orchestrator_chat_id, @worktree_cwd, @branch_name, @base_commit,
       @review_enabled, @epic_link_field_id, @default_worker_agent, @default_worker_model,
       @reviewer_session_id, @reviewer_agent, @reviewer_model,
       @round, @max_rounds, @actions_used, @max_actions, @plan_locked, @jira_verified,
       @prefetch_mode, @prefetch_note,
       @state, @active_child_key, @last_reviewer_family, @last_review_verdict, @max_rounds_hit,
       @workers_skip_permissions, @reviewer_baseline_head, @reviewer_baseline_status, @reviewer_baseline_refs,
       @current_labels_json, @bot_comment_ids_json, @reviewer_session_ids_json, @failed_reviewers_json,
       @jira_transitioned_in_review, @jira_removed_agent_ready,
       @delivery_id, @error, @created_at, @updated_at, @finished_at
     )
     ON CONFLICT (webhook_id, epic_key) DO UPDATE SET
       orchestrator_chat_id        = excluded.orchestrator_chat_id,
       worktree_cwd                = excluded.worktree_cwd,
       branch_name                 = excluded.branch_name,
       base_commit                 = excluded.base_commit,
       review_enabled              = excluded.review_enabled,
       epic_link_field_id          = excluded.epic_link_field_id,
       default_worker_agent        = excluded.default_worker_agent,
       default_worker_model        = excluded.default_worker_model,
       reviewer_session_id         = excluded.reviewer_session_id,
       reviewer_agent              = excluded.reviewer_agent,
       reviewer_model              = excluded.reviewer_model,
       round                       = excluded.round,
       max_rounds                  = excluded.max_rounds,
       actions_used                = excluded.actions_used,
       max_actions                 = excluded.max_actions,
       plan_locked                 = excluded.plan_locked,
       jira_verified               = excluded.jira_verified,
       prefetch_mode               = excluded.prefetch_mode,
       prefetch_note               = excluded.prefetch_note,
       state                       = excluded.state,
       active_child_key            = excluded.active_child_key,
       last_reviewer_family        = excluded.last_reviewer_family,
       last_review_verdict         = excluded.last_review_verdict,
       max_rounds_hit              = excluded.max_rounds_hit,
       workers_skip_permissions    = excluded.workers_skip_permissions,
       reviewer_baseline_head      = excluded.reviewer_baseline_head,
       reviewer_baseline_status    = excluded.reviewer_baseline_status,
       reviewer_baseline_refs      = excluded.reviewer_baseline_refs,
       current_labels_json         = excluded.current_labels_json,
       bot_comment_ids_json        = excluded.bot_comment_ids_json,
       reviewer_session_ids_json   = excluded.reviewer_session_ids_json,
       failed_reviewers_json       = excluded.failed_reviewers_json,
       jira_transitioned_in_review = excluded.jira_transitioned_in_review,
       jira_removed_agent_ready    = excluded.jira_removed_agent_ready,
       delivery_id                 = excluded.delivery_id,
       error                       = excluded.error,
       updated_at                  = excluded.updated_at,
       finished_at                 = excluded.finished_at`,
  ).run({
    ...row,
    failed_reviewers_json: row.failed_reviewers_json ?? null,
  });
  return readEpicOrchestration(db, row.webhook_id, row.epic_key)!;
}

export function readEpicOrchestration(
  db: Db,
  webhookId: string,
  epicKey: string,
): EpicOrchestrationRow | null {
  return (
    (db
      .prepare('SELECT * FROM epic_orchestrations WHERE webhook_id = ? AND epic_key = ?')
      .get(webhookId, epicKey) as EpicOrchestrationRow | undefined) ?? null
  );
}

export function readEpicOrchestrationById(db: Db, id: string): EpicOrchestrationRow | null {
  return (
    (db
      .prepare('SELECT * FROM epic_orchestrations WHERE id = ?')
      .get(id) as EpicOrchestrationRow | undefined) ?? null
  );
}

export function readEpicOrchestrationByChatId(
  db: Db,
  chatId: string,
): EpicOrchestrationRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM epic_orchestrations WHERE orchestrator_chat_id = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(chatId) as EpicOrchestrationRow | undefined) ?? null
  );
}

export function readEpicOrchestrationByDeliveryId(
  db: Db,
  deliveryId: string,
): EpicOrchestrationRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM epic_orchestrations WHERE delivery_id = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(deliveryId) as EpicOrchestrationRow | undefined) ?? null
  );
}

/**
 * Returns every epic orchestration associated with `issueKey`, whether
 * `issueKey` is the epic itself, one of its child tickets, or a key touched by
 * the orchestrator's Jira MCP calls (PA-200 echo rule).
 */
export function readEpicOrchestrationsForIssue(
  db: Db,
  issueKey: string,
): EpicOrchestrationRow[] {
  return db
    .prepare(
      `SELECT DISTINCT o.* FROM epic_orchestrations o
         LEFT JOIN epic_orchestration_children c ON c.orchestration_id = o.id
         LEFT JOIN epic_orchestration_echo_keys e ON e.orchestration_id = o.id
        WHERE o.epic_key = ? OR c.child_key = ? OR e.issue_key = ?
        ORDER BY o.updated_at DESC`,
    )
    .all(issueKey, issueKey, issueKey) as EpicOrchestrationRow[];
}

export function readLiveEpicOrchestrations(db: Db): EpicOrchestrationRow[] {
  return db
    .prepare(
      `SELECT * FROM epic_orchestrations
        WHERE state IN ('planning', 'running', 'awaiting_worker', 'awaiting_reviewer')
        ORDER BY updated_at DESC`,
    )
    .all() as EpicOrchestrationRow[];
}

/**
 * Most recent `finished_at` / `settled_at` across all epic orchestrations and
 * persisted echo keys covering `issueKey`, surviving child resets on re-run so
 * PA-197 echo grace windows are never truncated early.
 */
export function readLastSettledEpicOrchestrationAtForIssue(
  db: Db,
  issueKey: string,
): number | null {
  const row = db
    .prepare(
      `SELECT MAX(ts) AS last_at FROM (
         SELECT o.finished_at AS ts FROM epic_orchestrations o
           LEFT JOIN epic_orchestration_children c ON c.orchestration_id = o.id
          WHERE (o.epic_key = ? OR c.child_key = ?) AND o.finished_at IS NOT NULL
         UNION ALL
         SELECT e.settled_at AS ts FROM epic_orchestration_echo_keys e
          WHERE e.issue_key = ? AND e.settled_at IS NOT NULL
       )`,
    )
    .get(issueKey, issueKey, issueKey) as { last_at: number | null } | undefined;
  return row?.last_at ?? null;
}

export function upsertEpicEchoKey(
  db: Db,
  orchestrationId: string,
  issueKey: string,
  settledAt: number | null = null,
): void {
  db.prepare(
    `INSERT INTO epic_orchestration_echo_keys (orchestration_id, issue_key, settled_at)
     VALUES (?, ?, ?)
     ON CONFLICT (orchestration_id, issue_key) DO UPDATE SET
       settled_at = COALESCE(excluded.settled_at, epic_orchestration_echo_keys.settled_at)`,
  ).run(orchestrationId, issueKey.trim().toUpperCase(), settledAt);
}

export function markEpicEchoKeysSettled(
  db: Db,
  orchestrationId: string,
  settledAt: number,
): void {
  db.prepare(
    `UPDATE epic_orchestration_echo_keys SET settled_at = ?
      WHERE orchestration_id = ?`,
  ).run(settledAt, orchestrationId);
}

/**
 * Prune expired settled echo-key rows so `epic_orchestration_echo_keys` stays
 * bounded even though `epic_orchestrations` rows are reused across re-runs.
 */
export function pruneSettledEpicEchoKeys(db: Db, olderThanMs: number): number {
  return db
    .prepare(
      `DELETE FROM epic_orchestration_echo_keys
        WHERE settled_at IS NOT NULL AND settled_at < ?`,
    )
    .run(olderThanMs).changes;
}

type EpicOrchestrationPatch = Partial<
  Omit<EpicOrchestrationRow, 'id' | 'webhook_id' | 'epic_key' | 'created_at'>
>;

export function updateEpicOrchestration(
  db: Db,
  id: string,
  patch: EpicOrchestrationPatch,
): EpicOrchestrationRow | null {
  const existing = readEpicOrchestrationById(db, id);
  if (existing === null) return null;
  const keys = Object.keys(patch).filter((k) => k in patch) as (keyof EpicOrchestrationPatch)[];
  if (keys.length === 0) return existing;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE epic_orchestrations SET ${assignments} WHERE id = @id`).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    id,
  });
  return readEpicOrchestrationById(db, id);
}

export function incrementEpicOrchestrationActions(
  db: Db,
  id: string,
  now = Date.now(),
): EpicOrchestrationRow | null {
  db.prepare(
    'UPDATE epic_orchestrations SET actions_used = actions_used + 1, updated_at = ? WHERE id = ?',
  ).run(now, id);
  return readEpicOrchestrationById(db, id);
}

export function readEpicOrchestrationChildren(
  db: Db,
  orchestrationId: string,
): EpicOrchestrationChildRow[] {
  return db
    .prepare(
      'SELECT * FROM epic_orchestration_children WHERE orchestration_id = ? ORDER BY ordinal ASC, child_key ASC',
    )
    .all(orchestrationId) as EpicOrchestrationChildRow[];
}

export function readEpicOrchestrationChild(
  db: Db,
  orchestrationId: string,
  childKey: string,
): EpicOrchestrationChildRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM epic_orchestration_children WHERE orchestration_id = ? AND child_key = ?',
      )
      .get(orchestrationId, childKey) as EpicOrchestrationChildRow | undefined) ?? null
  );
}

export function readEpicOrchestrationChildBySession(
  db: Db,
  orchestrationId: string,
  sessionId: string,
): EpicOrchestrationChildRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM epic_orchestration_children WHERE orchestration_id = ? AND worker_session_id = ? LIMIT 1',
      )
      .get(orchestrationId, sessionId) as EpicOrchestrationChildRow | undefined) ?? null
  );
}

export function upsertEpicOrchestrationChild(
  db: Db,
  row: EpicOrchestrationChildRow,
): EpicOrchestrationChildRow {
  db.prepare(
    `INSERT INTO epic_orchestration_children (
       id, orchestration_id, child_key, ordinal, summary, depends_on_json, labels_json,
       state, worker_session_id, worker_agent_session_id, worker_agent, worker_model,
       last_verdict, commits_json, pending_approval, error, created_at, updated_at
     ) VALUES (
       @id, @orchestration_id, @child_key, @ordinal, @summary, @depends_on_json, @labels_json,
       @state, @worker_session_id, @worker_agent_session_id, @worker_agent, @worker_model,
       @last_verdict, @commits_json, @pending_approval, @error, @created_at, @updated_at
     )
     ON CONFLICT (orchestration_id, child_key) DO UPDATE SET
       ordinal                 = excluded.ordinal,
       summary                 = excluded.summary,
       depends_on_json         = excluded.depends_on_json,
       labels_json             = excluded.labels_json,
       state                   = excluded.state,
       worker_session_id       = excluded.worker_session_id,
       worker_agent_session_id = excluded.worker_agent_session_id,
       worker_agent            = excluded.worker_agent,
       worker_model            = excluded.worker_model,
       last_verdict            = excluded.last_verdict,
       commits_json            = excluded.commits_json,
       pending_approval        = excluded.pending_approval,
       error                   = excluded.error,
       updated_at              = excluded.updated_at`,
  ).run(row);
  return readEpicOrchestrationChild(db, row.orchestration_id, row.child_key)!;
}

export function deleteEpicOrchestrationChild(
  db: Db,
  orchestrationId: string,
  childKey: string,
): void {
  db.prepare(
    'DELETE FROM epic_orchestration_children WHERE orchestration_id = ? AND child_key = ?',
  ).run(orchestrationId, childKey);
}

type EpicOrchestrationChildPatch = Partial<
  Omit<EpicOrchestrationChildRow, 'id' | 'orchestration_id' | 'child_key' | 'created_at'>
>;

export function updateEpicOrchestrationChild(
  db: Db,
  orchestrationId: string,
  childKey: string,
  patch: EpicOrchestrationChildPatch,
): EpicOrchestrationChildRow | null {
  const existing = readEpicOrchestrationChild(db, orchestrationId, childKey);
  if (existing === null) return null;
  const keys = Object.keys(patch).filter((k) => k in patch) as (keyof EpicOrchestrationChildPatch)[];
  if (keys.length === 0) return existing;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  db.prepare(
    `UPDATE epic_orchestration_children SET ${assignments} WHERE orchestration_id = @orchestration_id AND child_key = @child_key`,
  ).run({
    ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? null])),
    orchestration_id: orchestrationId,
    child_key: childKey,
  });
  return readEpicOrchestrationChild(db, orchestrationId, childKey);
}

export function deleteEpicOrchestrationChildren(db: Db, orchestrationId: string): void {
  db.prepare('DELETE FROM epic_orchestration_children WHERE orchestration_id = ?').run(
    orchestrationId,
  );
}

// ---- PA-290: Session holder reattach state & hashed per-session MCP tokens ----

export interface SessionHolderStatePatch {
  holder_process_id?: string | null;
  holder_last_seq?: number;
  holder_init_reply_json?: string | null;
  holder_pending_control_requests_json?: string | null;
  holder_seen_uuids_json?: string | null;
  holder_direct_reason?: string | null;
  additional_directories_json?: string | null;
}

export function updateSessionHolderState(
  db: Db,
  sessionId: string,
  patch: SessionHolderStatePatch,
): void {
  const keys = Object.keys(patch).filter((k) => patch[k as keyof SessionHolderStatePatch] !== undefined);
  if (keys.length === 0) return;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  const params: Record<string, unknown> = { id: sessionId };
  for (const k of keys) {
    params[k] = patch[k as keyof SessionHolderStatePatch] ?? null;
  }
  db.prepare(`UPDATE sessions SET ${assignments} WHERE id = @id`).run(params);
}

export function upsertSessionMcpToken(db: Db, row: SessionMcpTokenRow): void {
  db.prepare(
    `INSERT INTO session_mcp_tokens (session_id, kind, principal_id, token_sha256, meta_json, created_at)
     VALUES (@session_id, @kind, @principal_id, @token_sha256, @meta_json, @created_at)
     ON CONFLICT (session_id, kind) DO UPDATE SET
       principal_id = excluded.principal_id,
       token_sha256 = excluded.token_sha256,
       meta_json    = excluded.meta_json,
       created_at   = excluded.created_at`,
  ).run(row);
}

export function readSessionMcpTokens(db: Db, sessionId: string): SessionMcpTokenRow[] {
  return db
    .prepare('SELECT * FROM session_mcp_tokens WHERE session_id = ?')
    .all(sessionId) as SessionMcpTokenRow[];
}

export function readAllSessionMcpTokens(db: Db): SessionMcpTokenRow[] {
  return db.prepare('SELECT * FROM session_mcp_tokens').all() as SessionMcpTokenRow[];
}

export function deleteSessionMcpTokens(db: Db, sessionId: string): void {
  db.prepare('DELETE FROM session_mcp_tokens WHERE session_id = ?').run(sessionId);
}

export function deleteSessionMcpTokenKind(
  db: Db,
  sessionId: string,
  kind: SessionMcpTokenKind,
): void {
  db.prepare('DELETE FROM session_mcp_tokens WHERE session_id = ? AND kind = ?').run(
    sessionId,
    kind,
  );
}

export function deleteAllSessionMcpTokensByKind(db: Db, kind: SessionMcpTokenKind): void {
  db.prepare('DELETE FROM session_mcp_tokens WHERE kind = ?').run(kind);
}

export function pruneSessionMcpTokensExcept(db: Db, liveSessionIds: readonly string[]): void {
  if (liveSessionIds.length === 0) {
    db.prepare('DELETE FROM session_mcp_tokens').run();
    return;
  }
  const placeholders = liveSessionIds.map(() => '?').join(', ');
  db.prepare(`DELETE FROM session_mcp_tokens WHERE session_id NOT IN (${placeholders})`).run(
    ...liveSessionIds,
  );
}

// ---- PA-291: Shared-daemon holder state (`opencode`, `codex`) ----

export function upsertHolderSharedServer(db: Db, row: HolderSharedServerRow): void {
  db.prepare(
    `INSERT INTO holder_shared_servers (engine, holder_process_id, pid, last_seq, state_json, updated_at)
     VALUES (@engine, @holder_process_id, @pid, @last_seq, @state_json, @updated_at)
     ON CONFLICT (engine) DO UPDATE SET
       holder_process_id = excluded.holder_process_id,
       pid               = excluded.pid,
       last_seq          = excluded.last_seq,
       state_json        = excluded.state_json,
       updated_at        = excluded.updated_at`,
  ).run(row);
}

export function updateHolderSharedServer(
  db: Db,
  engine: HolderSharedServerEngine,
  patch: { last_seq?: number; state_json?: string; pid?: number | null },
): void {
  const assignments: string[] = ['updated_at = @updated_at'];
  const params: Record<string, unknown> = { engine, updated_at: Date.now() };
  if (patch.last_seq !== undefined) {
    assignments.push('last_seq = @last_seq');
    params.last_seq = patch.last_seq;
  }
  if (patch.state_json !== undefined) {
    assignments.push('state_json = @state_json');
    params.state_json = patch.state_json;
  }
  if (patch.pid !== undefined) {
    assignments.push('pid = @pid');
    params.pid = patch.pid;
  }
  db.prepare(`UPDATE holder_shared_servers SET ${assignments.join(', ')} WHERE engine = @engine`).run(
    params,
  );
}

export function readHolderSharedServer(
  db: Db,
  engine: HolderSharedServerEngine,
): HolderSharedServerRow | null {
  const row = db
    .prepare('SELECT * FROM holder_shared_servers WHERE engine = ?')
    .get(engine) as HolderSharedServerRow | undefined;
  return row ?? null;
}

export function readAllHolderSharedServers(db: Db): HolderSharedServerRow[] {
  return db.prepare('SELECT * FROM holder_shared_servers').all() as HolderSharedServerRow[];
}

export function deleteHolderSharedServer(db: Db, engine: HolderSharedServerEngine): void {
  db.prepare('DELETE FROM holder_shared_servers WHERE engine = ?').run(engine);
}
