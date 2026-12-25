import { z } from 'zod';
import { LIMITS } from './limits.js';
import { HubHostId } from './hub-registry.js';
import { ResolvedVaultIcon } from './notes-icons.js';
import { ObsidianExcalidrawConfig } from './notes-excalidraw.js';
import { IsoDateString, TaskPriority } from './notes-tasks.js';
import { VaultNoteAutocompleteOverride } from './note-complete.js';
import { VaultNoteDictationCleanupOverride } from './note-dictation-cleanup.js';
import {
  MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH,
  MAX_VAULT_KNOWLEDGE_SOURCES,
  VAULT_KNOWLEDGE_SOURCE_ID_RE,
  VaultKnowledgeSource,
  VaultKnowledgeSourceAuthority,
  VaultKnowledgeSourceBase,
  VaultKnowledgeSourceKind,
  VaultKnowledgeSourceTier,
  validateKnowledgeSourceAdminUrl,
  validateKnowledgeSourceUrlOrQuery,
  validateVaultKnowledgeFolderPath,
} from './notes-config.js';
import { ChatSummary, GitStatus } from './session.js';
import {
  DocFileEntry,
  DocFileKind,
  DocSearchMatchType,
  DocWorkspaceExtractionProgress,
  DocWorkspaceIndexMode,
  DocWorkspaceIndexStatus,
  DocWorkspaceSearchMode,
  DocWorkspaceTruncationReason,
  PlannerChat,
  UndoTurnConflict,
  VaultWatcherStatus,
} from './planner.js';

/**
 * PA-188 (Notes 1): Obsidian-style Notes vaults.
 *
 * A vault is not a fourth workspace type — it is a registered project folder
 * (`WorkspaceRegistry`) paired with a document workspace (`doc_workspaces` with
 * `kind = 'notes'`). These schemas define the read-only `.obsidian/` config
 * view, vault lifecycle DTOs, and optimistic-concurrency note read/write DTOs.
 */

/**
 * Virtual note path for the per-vault settings page (`#/notes/<vaultId>/settings`).
 * Mirrors `CALENDAR_VIRTUAL_PATH = 'calendar'` so Vault Settings opens as a
 * full-pane virtual view tab inside `NotesVaultPage`.
 */
export const VAULT_SETTINGS_VIRTUAL_PATH = 'settings' as const;

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Virtual note path for the opt-in
 * Knowledge Hub view (`#/notes/<vaultId>/__knowledge__`). Only shown in the
 * sidebar and phone drawer when `.pocketagent-notes/vault.json` has
 * `knowledge.enabled === true`.
 */
export const KNOWLEDGE_HUB_VIRTUAL_PATH = '__knowledge__' as const;

export const ObsidianLinkStyle = z.enum(['wikilink', 'markdown']);
export type ObsidianLinkStyle = z.infer<typeof ObsidianLinkStyle>;

export const ObsidianNewFileLocation = z.enum(['root', 'current', 'folder']);
export type ObsidianNewFileLocation = z.infer<typeof ObsidianNewFileLocation>;

/**
 * Subset of `.obsidian/daily-notes.json`, parsed read-only so Notes 8 (quick
 * capture) can consume it without changing the vault DTO shape.
 */
export const ObsidianDailyNotesConfig = z.object({
  folder: z.string(),
  format: z.string(),
  template: z.string(),
  /**
   * Optional raw folder value from `.obsidian/daily-notes.json` populated only
   * when it fails capture validation (e.g. `.daily` or `***`) so the web sheet
   * preview matches server-side capture refusal instead of showing vault root.
   */
  invalidFolder: z.string().optional(),
});
export type ObsidianDailyNotesConfig = z.infer<typeof ObsidianDailyNotesConfig>;

/**
 * Read-only view of `.obsidian/app.json` and `.obsidian/daily-notes.json`.
 * PocketAgent never creates or modifies files under `.obsidian/`.
 */
export const ObsidianVaultConfig = z.object({
  newFileLocation: ObsidianNewFileLocation,
  newFileFolderPath: z.string(),
  attachmentFolderPath: z.string(),
  linkStyle: ObsidianLinkStyle,
  dailyNotes: ObsidianDailyNotesConfig.nullable(),
});
export type ObsidianVaultConfig = z.infer<typeof ObsidianVaultConfig>;

/**
 * PA-190 (Notes 3): Per-vault git sync engine status, conflict details, and
 * opt-in worktree merge DTOs.
 */
export const VaultSyncState = z.enum([
  'idle',
  'syncing',
  'paused',
  'conflict',
  'error',
  'no_remote',
]);
export type VaultSyncState = z.infer<typeof VaultSyncState>;

export const VaultSyncConflictFileStatus = z.enum(['modified', 'added', 'deleted']);
export type VaultSyncConflictFileStatus = z.infer<typeof VaultSyncConflictFileStatus>;

export const VaultSyncConflictFileSummary = z.object({
  path: z.string(),
  localStatus: VaultSyncConflictFileStatus,
  remoteStatus: VaultSyncConflictFileStatus,
  isBinary: z.boolean(),
});
export type VaultSyncConflictFileSummary = z.infer<typeof VaultSyncConflictFileSummary>;

export const VaultSyncConflictSummary = z.object({
  detectedAt: z.number().int(),
  branch: z.string(),
  upstream: z.string(),
  localHeadSha: z.string(),
  remoteSha: z.string(),
  baseSha: z.string().nullable(),
  files: z.array(VaultSyncConflictFileSummary),
});
export type VaultSyncConflictSummary = z.infer<typeof VaultSyncConflictSummary>;

export const VaultSyncStatus = z.object({
  state: VaultSyncState,
  paused: z.boolean(),
  /** Automatic sync interval in seconds (`0` disables interval sync; default 300). */
  intervalSeconds: z.number().int().min(0),
  hasRemote: z.boolean(),
  remoteName: z.string().nullable(),
  upstreamRef: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  dirtyCount: z.number().int().nonnegative(),
  lastSyncAt: z.number().int().nullable(),
  lastAttemptAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
  /** True when a sync trigger was deferred because an agent or chat is mid-turn in the vault tree. */
  waitingForTurn: z.boolean(),
  conflict: VaultSyncConflictSummary.nullable(),
});
export type VaultSyncStatus = z.infer<typeof VaultSyncStatus>;

export const VaultSyncConflictFileDetail = VaultSyncConflictFileSummary.extend({
  localContent: z.string().nullable(),
  remoteContent: z.string().nullable(),
  baseContent: z.string().nullable(),
  diskContent: z.string().nullable(),
  truncated: z.boolean().optional(),
});
export type VaultSyncConflictFileDetail = z.infer<typeof VaultSyncConflictFileDetail>;

export const VaultSyncConflictsResponse = z.object({
  vaultId: z.string(),
  conflict: VaultSyncConflictSummary.nullable(),
  files: z.array(VaultSyncConflictFileDetail),
});
export type VaultSyncConflictsResponse = z.infer<typeof VaultSyncConflictsResponse>;

export const VaultSyncConflictResolutionChoice = z.enum([
  'local',
  'remote',
  'disk',
  'custom',
  'delete',
]);
export type VaultSyncConflictResolutionChoice = z.infer<typeof VaultSyncConflictResolutionChoice>;

export const VaultSyncConflictFileResolution = z.object({
  path: z.string().trim().min(1).max(1024),
  choice: VaultSyncConflictResolutionChoice,
  content: z.string().optional(),
});
export type VaultSyncConflictFileResolution = z.infer<typeof VaultSyncConflictFileResolution>;

export const ResolveVaultSyncConflictsRequest = z.object({
  resolutions: z.array(VaultSyncConflictFileResolution).min(1),
  resumeSync: z.boolean().optional(),
});
export type ResolveVaultSyncConflictsRequest = z.infer<typeof ResolveVaultSyncConflictsRequest>;

export const TriggerVaultSyncResponse = z.object({
  ok: z.literal(true),
  syncStatus: VaultSyncStatus,
});
export type TriggerVaultSyncResponse = z.infer<typeof TriggerVaultSyncResponse>;

export const VaultWorktreeInfo = z.object({
  cwd: z.string(),
  branch: z.string(),
  headSha: z.string(),
  aheadOfMain: z.number().int().nonnegative(),
  dirtyCount: z.number().int().nonnegative(),
  hasActiveSession: z.boolean(),
});
export type VaultWorktreeInfo = z.infer<typeof VaultWorktreeInfo>;

export const VaultWorktreesResponse = z.object({
  mainBranch: z.string().nullable(),
  worktrees: z.array(VaultWorktreeInfo),
});
export type VaultWorktreesResponse = z.infer<typeof VaultWorktreesResponse>;

export const CreateVaultWorktreeRequest = z.object({
  branchName: z.string().trim().min(1).max(160),
});
export type CreateVaultWorktreeRequest = z.infer<typeof CreateVaultWorktreeRequest>;

export const VaultWorktreeCommitSummary = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  author: z.string(),
  committedAt: z.number().int(),
});
export type VaultWorktreeCommitSummary = z.infer<typeof VaultWorktreeCommitSummary>;

export const VaultWorktreeDiffFile = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  isBinary: z.boolean(),
});
export type VaultWorktreeDiffFile = z.infer<typeof VaultWorktreeDiffFile>;

export const VaultWorktreeDiffResponse = z.object({
  mainBranch: z.string(),
  branch: z.string(),
  cwd: z.string(),
  commits: z.array(VaultWorktreeCommitSummary),
  dirtyFiles: z.array(z.string()),
  files: z.array(VaultWorktreeDiffFile),
  patch: z.string(),
  truncated: z.boolean(),
});
export type VaultWorktreeDiffResponse = z.infer<typeof VaultWorktreeDiffResponse>;

export const MergeVaultWorktreeRequest = z.object({
  branch: z.string().trim().min(1).max(160),
  removeWorktree: z.boolean().optional(),
  commitDirty: z.boolean().optional(),
});
export type MergeVaultWorktreeRequest = z.infer<typeof MergeVaultWorktreeRequest>;

export const MergeVaultWorktreeResponse = z.object({
  ok: z.literal(true),
  mergedBranch: z.string(),
  mainBranch: z.string(),
  worktreeRemoved: z.boolean(),
  syncStatus: VaultSyncStatus,
});
export type MergeVaultWorktreeResponse = z.infer<typeof MergeVaultWorktreeResponse>;

export const DiscardVaultWorktreeRequest = z.object({
  branch: z.string().trim().min(1).max(160),
});
export type DiscardVaultWorktreeRequest = z.infer<typeof DiscardVaultWorktreeRequest>;

export const NoteVaultInfo = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  workspaceLabel: z.string(),
  createdAt: z.number().int(),
  kind: z.literal('notes'),
  indexEnabled: z.boolean(),
  indexMode: DocWorkspaceIndexMode,
  indexStatus: DocWorkspaceIndexStatus.optional(),
  watcherStatus: VaultWatcherStatus.optional(),
  syncStatus: VaultSyncStatus.optional(),
  worktreeCount: z.number().int().nonnegative().optional(),
  autoApproveEdits: z.boolean(),
  /** PA-298: Per-vault opt-in for handwriting recognition (strictly OFF by default). */
  handwritingRecognitionEnabled: z.boolean().optional(),
  /** PA-311: Per-vault override for model-backed inline note autocomplete (`'inherit'` by default). */
  noteAutocompleteMode: VaultNoteAutocompleteOverride.optional(),
  /** PA-319: Per-vault override for Notes voice dictation LLM cleanup (`'inherit'` by default; `'off'` locks cleanup off). */
  noteDictationCleanupMode: VaultNoteDictationCleanupOverride.optional(),
  inboxDir: z.string(),
  versionStoreAvailable: z.boolean(),
  /** Vaults edit in place by default; worktrees are opt-in for large reorganizations. */
  defaultWorktreeMode: z.literal('none'),
  isGitRepo: z.boolean(),
  gitBranch: z.string().nullable(),
  gitStatus: GitStatus.nullable(),
  obsidianConfig: ObsidianVaultConfig,
  /** PA-209: Strictly read-only subset of `.obsidian/plugins/obsidian-excalidraw-plugin/data.json`. */
  excalidrawConfig: ObsidianExcalidrawConfig.optional(),
  /** True when the user pinned this Notes vault in the tree or desktop tab strip. */
  pinned: z.boolean().optional(),
  /** Count of pinned notes inside this vault (omitted when zero). */
  pinnedNoteCount: z.number().int().nonnegative().optional(),
});
export type NoteVaultInfo = z.infer<typeof NoteVaultInfo>;

export const NoteVaultListResponse = z.object({
  vaults: z.array(NoteVaultInfo),
});
export type NoteVaultListResponse = z.infer<typeof NoteVaultListResponse>;

export const CreateNewVaultRequest = z.object({
  mode: z.literal('new'),
  name: z.string().trim().min(1).max(120),
  /** Optional parent directory; defaults to the host's configured `notesVaultsDir` (creating it if needed). */
  parentDir: z.string().trim().min(1).max(2048).optional(),
  /** Optional single folder segment; defaults to a sanitized slug of `name`. */
  folderName: z.string().trim().min(1).max(120).optional(),
});
export type CreateNewVaultRequest = z.infer<typeof CreateNewVaultRequest>;

export const CloneVaultRequest = z.object({
  mode: z.literal('clone'),
  /** Git remote URL (SSH or HTTPS); cloned using the server user's existing SSH key / credential helper. */
  remoteUrl: z.string().trim().min(1).max(2048),
  /** Optional parent directory; defaults to the host's configured `notesVaultsDir` (creating it if needed). */
  parentDir: z.string().trim().min(1).max(2048).optional(),
  /** Optional single folder segment; inferred from `remoteUrl` when omitted. */
  folderName: z.string().trim().min(1).max(120).optional(),
  /** Optional display label; defaults to `folderName`. */
  name: z.string().trim().min(1).max(120).optional(),
});
export type CloneVaultRequest = z.infer<typeof CloneVaultRequest>;

/**
 * Shared slug helper so the server and CreateVaultDialog preview derive the
 * exact same default folder segment from a vault label.
 */
export function deriveVaultFolderName(label: string): string {
  const cleaned = label
    .trim()
    .replace(/[/\\:\0*?<>|"]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned || 'notes-vault';
}

/**
 * Shared helper so the server and CreateVaultDialog preview infer the exact
 * same default folder segment from a git remote URL.
 */
export function inferVaultFolderNameFromRemote(remoteUrl: string): string {
  const stripped = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const lastSlash = stripped.lastIndexOf('/');
  const lastColon = stripped.lastIndexOf(':');
  const idx = Math.max(lastSlash, lastColon);
  const candidate = (idx >= 0 ? stripped.slice(idx + 1) : stripped).trim();
  return candidate.slice(0, 120) || 'notes-vault';
}

export const CreateVaultRequest = z.discriminatedUnion('mode', [
  CreateNewVaultRequest,
  CloneVaultRequest,
]);
export type CreateVaultRequest = z.infer<typeof CreateVaultRequest>;

/**
 * Vault updates intentionally omit `path`: renaming a vault changes the label
 * only because Claude transcripts are keyed on cwd and session rows store
 * absolute paths.
 */
export const UpdateVaultRequest = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  indexMode: DocWorkspaceIndexMode.optional(),
  autoApproveEdits: z.boolean().optional(),
  /** PA-298: Per-vault opt-in for handwriting recognition (OFF by default; backfills when enabled). */
  handwritingRecognitionEnabled: z.boolean().optional(),
  /** PA-311: Per-vault override for model-backed inline note autocomplete (`'inherit' | 'off' | 'on'`). */
  noteAutocompleteMode: VaultNoteAutocompleteOverride.optional(),
  /** PA-319: Per-vault override for Notes voice dictation LLM cleanup (`'inherit' | 'off' | 'on-stop' | 'live'`). */
  noteDictationCleanupMode: VaultNoteDictationCleanupOverride.optional(),
  inboxDir: z.string().trim().min(1).max(120).optional(),
  syncPaused: z.boolean().optional(),
  syncIntervalSeconds: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= 30 && v <= 86_400), {
      message: 'Sync interval must be 0 (manual only) or between 30 and 86400 seconds.',
    })
    .optional(),
});
export type UpdateVaultRequest = z.infer<typeof UpdateVaultRequest>;

export const NoteVaultTreeResponse = z.object({
  vault: NoteVaultInfo,
  entries: z.array(DocFileEntry),
  hasBrief: z.boolean(),
  progress: DocWorkspaceExtractionProgress,
  /** True when the walk did not inspect the entire tree (entry cap, depth cap, or unreadable subfolder). */
  truncated: z.boolean().optional(),
  /** Specific reason `truncated` was set, so the UI can distinguish entry cap, depth cap, and read errors. */
  truncationReason: DocWorkspaceTruncationReason.optional(),
  /** Effective entry cap applied when `truncated` is true. */
  maxEntries: z.number().int().positive().optional(),
});
export type NoteVaultTreeResponse = z.infer<typeof NoteVaultTreeResponse>;

export const NoteDocumentResponse = z.object({
  path: z.string(),
  name: z.string(),
  content: z.string(),
  /** Current SHA-256 content hash used as `baseVersion` on subsequent saves. */
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  lastActor: z.string().nullable().optional(),
  lastUpdatedAt: z.number().int().nullable().optional(),
});
export type NoteDocumentResponse = z.infer<typeof NoteDocumentResponse>;

export const CreateNoteRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  content: z.string().default(''),
});
export type CreateNoteRequest = z.infer<typeof CreateNoteRequest>;

export const SetNotePinRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  pinned: z.boolean(),
});
export type SetNotePinRequest = z.infer<typeof SetNotePinRequest>;

export const SetNotePinResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  pinned: z.boolean(),
});
export type SetNotePinResponse = z.infer<typeof SetNotePinResponse>;

export const SetNoteStarRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  starred: z.boolean(),
});
export type SetNoteStarRequest = z.infer<typeof SetNoteStarRequest>;

export const SetNoteStarResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  starred: z.boolean(),
});
export type SetNoteStarResponse = z.infer<typeof SetNoteStarResponse>;

export const SaveNoteRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  content: z.string(),
  /** Required SHA-256 version from the last load or save; stale writes are refused with 409. */
  baseVersion: z.string().trim().min(8).max(128),
});
export type SaveNoteRequest = z.infer<typeof SaveNoteRequest>;

export const SaveNoteResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  unchanged: z.boolean().optional(),
  versionId: z.string().optional(),
});
export type SaveNoteResponse = z.infer<typeof SaveNoteResponse>;

export const NoteVersionConflictDetail = z.object({
  currentVersion: z.string(),
  actor: z.string(),
  actorLabel: z.string(),
  changedAt: z.number().int(),
});
export type NoteVersionConflictDetail = z.infer<typeof NoteVersionConflictDetail>;

/**
 * PA-189 (Notes 2): Vault-scoped live events pushed over `GET /api/notes/vaults/:id/events`.
 *
 * Uses SSE rather than `/api/ws` so no `PROTOCOL_VERSION` bump is needed and
 * the Hub's unbuffered HTTP proxy forwards it transparently.
 */
export const NoteVaultConnectedEvent = z.object({
  type: z.literal('connected'),
  vaultId: z.string(),
  watcherStatus: VaultWatcherStatus,
  syncStatus: VaultSyncStatus.optional(),
});
export type NoteVaultConnectedEvent = z.infer<typeof NoteVaultConnectedEvent>;

export const NoteVaultFileChangedEvent = z.object({
  type: z.literal('file_changed'),
  vaultId: z.string(),
  path: z.string(),
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  actor: z.string(),
  actorLabel: z.string(),
  changedAt: z.number().int(),
  created: z.boolean().optional(),
});
export type NoteVaultFileChangedEvent = z.infer<typeof NoteVaultFileChangedEvent>;

export const NoteVaultFileDeletedEvent = z.object({
  type: z.literal('file_deleted'),
  vaultId: z.string(),
  path: z.string(),
  actor: z.string(),
  actorLabel: z.string(),
  changedAt: z.number().int(),
});
export type NoteVaultFileDeletedEvent = z.infer<typeof NoteVaultFileDeletedEvent>;

export const NoteVaultFileRenamedEvent = z.object({
  type: z.literal('file_renamed'),
  vaultId: z.string(),
  fromPath: z.string(),
  toPath: z.string(),
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  actor: z.string(),
  actorLabel: z.string(),
  changedAt: z.number().int(),
});
export type NoteVaultFileRenamedEvent = z.infer<typeof NoteVaultFileRenamedEvent>;

export const NoteVaultTreeChangedEvent = z.object({
  type: z.literal('tree_changed'),
  vaultId: z.string(),
  changedAt: z.number().int(),
});
export type NoteVaultTreeChangedEvent = z.infer<typeof NoteVaultTreeChangedEvent>;

export const NoteVaultWatcherStatusEvent = z.object({
  type: z.literal('watcher_status'),
  vaultId: z.string(),
  status: VaultWatcherStatus,
});
export type NoteVaultWatcherStatusEvent = z.infer<typeof NoteVaultWatcherStatusEvent>;

export const NoteVaultResyncEvent = z.object({
  type: z.literal('vault_resync'),
  vaultId: z.string(),
  changedAt: z.number().int(),
  reason: z.string(),
});
export type NoteVaultResyncEvent = z.infer<typeof NoteVaultResyncEvent>;

export const NoteVaultSyncStatusEvent = z.object({
  type: z.literal('sync_status'),
  vaultId: z.string(),
  status: VaultSyncStatus,
});
export type NoteVaultSyncStatusEvent = z.infer<typeof NoteVaultSyncStatusEvent>;

export const NoteVaultWorktreesChangedEvent = z.object({
  type: z.literal('worktrees_changed'),
  vaultId: z.string(),
  changedAt: z.number().int(),
});
export type NoteVaultWorktreesChangedEvent = z.infer<typeof NoteVaultWorktreesChangedEvent>;

/**
 * PA-203 (Notes v2): Emitted when `.pocketagent-notes/vault.json` changes
 * (via PATCH, git sync, or external edit) so open vault pages refresh config.
 */
export const NoteVaultConfigChangedEvent = z.object({
  type: z.literal('config_changed'),
  vaultId: z.string(),
  version: z.string().nullable(),
  changedAt: z.number().int(),
});
export type NoteVaultConfigChangedEvent = z.infer<typeof NoteVaultConfigChangedEvent>;

/**
 * PA-281 (Notes Annotations 1/5): Emitted when a note's annotation sidecar
 * under `.annotations/` changes (via API, git sync, or external edit) so open
 * note views refresh annotations with zero `PROTOCOL_VERSION` bump.
 */
export const NoteVaultAnnotationsChangedEvent = z.object({
  type: z.literal('annotations_changed'),
  vaultId: z.string(),
  path: z.string(),
  version: z.string().nullable().optional(),
  changedAt: z.number().int(),
});
export type NoteVaultAnnotationsChangedEvent = z.infer<typeof NoteVaultAnnotationsChangedEvent>;

export const NoteVaultEvent = z.discriminatedUnion('type', [
  NoteVaultConnectedEvent,
  NoteVaultFileChangedEvent,
  NoteVaultFileDeletedEvent,
  NoteVaultFileRenamedEvent,
  NoteVaultTreeChangedEvent,
  NoteVaultWatcherStatusEvent,
  NoteVaultResyncEvent,
  NoteVaultSyncStatusEvent,
  NoteVaultWorktreesChangedEvent,
  NoteVaultConfigChangedEvent,
  NoteVaultAnnotationsChangedEvent,
]);
export type NoteVaultEvent = z.infer<typeof NoteVaultEvent>;

export const RescanVaultResponse = z.object({
  ok: z.literal(true),
  watcherStatus: VaultWatcherStatus,
});
export type RescanVaultResponse = z.infer<typeof RescanVaultResponse>;

/**
 * PA-191 (Notes 4): Coding-agent chat belonging to a Notes vault (either the
 * main vault checkout or one of its opt-in reorganization worktrees). Reuses
 * `ChatSummary` verbatim so PA-165 status dots (`chatDotState`) stay identical.
 */
export const NoteVaultCodingChat = ChatSummary.extend({
  cwd: z.string(),
  worktreeBranch: z.string().nullable(),
});
export type NoteVaultCodingChat = z.infer<typeof NoteVaultCodingChat>;

/**
 * PA-191 (Notes 4): Response from `GET /api/notes/vaults/:id/chats` listing
 * both structured coding-agent chats (cwd = vault / vault worktrees) and
 * Pocket Agent chats attached to this vault's doc workspace.
 */
export const NoteVaultChatsResponse = z.object({
  vaultId: z.string(),
  codingChats: z.array(NoteVaultCodingChat),
  plannerChats: z.array(PlannerChat),
});
export type NoteVaultChatsResponse = z.infer<typeof NoteVaultChatsResponse>;

/**
 * PA-192 (Notes 5): In-memory MCP server name auto-attached to structured
 * Claude-family sessions started inside a Notes vault (same mechanism as
 * `FLEET_MCP_SERVER_NAME` from PA-169).
 */
export const NOTES_MCP_SERVER_NAME = 'pocketagent-notes';

/**
 * PA-192 / PA-193 (Notes 5 & 6): Closed set of read-only `/mcp` tools granted
 * to an auto-attached vault coding session. Never includes any write tool or
 * session-starting tool.
 */
export const NOTES_MCP_TOOL_NAMES = [
  'list_vaults',
  'search_notes',
  'get_backlinks',
  'read_note',
  'query_tasks',
  'list_note_annotations',
  'get_vault_health',
  'get_learning_progress',
  'search_stickers',
  'list_holidays',
  'get_planner_layout',
  'render_ink_page',
  'get_coderpad_snapshot',
  'get_live_audio_transcript',
  'list_open_tabs',
  'read_open_tab',
] as const;
export type NotesMcpToolName = (typeof NOTES_MCP_TOOL_NAMES)[number];

export const NotesSearchRequest = z.object({
  query: z.string().trim().min(1).max(2000),
  /** Optional subset of vault names or IDs; omitted/empty covers all vaults. */
  vaults: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  /** Optional relative file or folder path prefix within each searched vault. */
  path: z.string().trim().max(1024).optional(),
  /** Optional Obsidian tag filter (with or without leading `#`, supports nested tags). */
  tag: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type NotesSearchRequest = z.infer<typeof NotesSearchRequest>;

export const NoteSearchInkMatch = z.object({
  page: z.number().int().min(1).max(2_000),
  groupId: z.string().min(1).max(80).optional(),
  date: z.string().max(32).optional(),
  displayDate: z.string().max(64).optional(),
  context: z.string().max(120).optional(),
  matchedText: z.string().max(300).optional(),
  summary: z.string().max(400).optional(),
});
export type NoteSearchInkMatch = z.infer<typeof NoteSearchInkMatch>;

export const NoteSearchHit = z.object({
  vaultId: z.string(),
  /** Human-readable vault label (`doc_workspaces.name`). */
  vault: z.string(),
  path: z.string(),
  kind: DocFileKind,
  /** Current SHA-256 content hash (`baseVersion` for follow-up edits). */
  version: z.string(),
  ordinal: z.number().int().nonnegative(),
  /** Sanitized heading/section/page/line location (e.g. `§Roadmap`). */
  location: z.string(),
  snippet: z.string(),
  /** Relevance score normalized to `[0, 1]` for cross-vault and Hub (PA-196) merging. */
  score: z.number().min(0).max(1),
  matchType: DocSearchMatchType,
  /** PA-205: Optional resolved icon for this note (frontmatter / vault.json / Iconize). */
  icon: ResolvedVaultIcon.nullable().optional(),
  /** PA-298: Optional parsed ink notebook hit metadata (page, groupId, date, context). */
  inkMatch: NoteSearchInkMatch.optional(),
});
export type NoteSearchHit = z.infer<typeof NoteSearchHit>;

export const NoteSearchVaultSummary = z.object({
  id: z.string(),
  name: z.string(),
  indexMode: DocWorkspaceIndexMode,
  searchMode: DocWorkspaceSearchMode,
  degradedReason: z.string().nullable(),
});
export type NoteSearchVaultSummary = z.infer<typeof NoteSearchVaultSummary>;

export const NotesSearchResponse = z.object({
  query: z.string(),
  mode: DocWorkspaceSearchMode,
  degradedReason: z.string().nullable(),
  vaultsSearched: z.array(NoteSearchVaultSummary),
  results: z.array(NoteSearchHit),
});
export type NotesSearchResponse = z.infer<typeof NotesSearchResponse>;

/**
 * PA-193 (Notes 6): Server-side content-addressed link & tag index DTOs —
 * backlinks (linked & unlinked mentions), nested tags view, Quick Switcher
 * note metadata, and atomic link-updating rename/move with single undo.
 */
export const NoteBacklinkSyntax = z.enum(['wikilink', 'markdown']);
export type NoteBacklinkSyntax = z.infer<typeof NoteBacklinkSyntax>;

export const NoteBacklinkMatch = z.object({
  /** 1-based line number in the source note. */
  line: z.number().int().positive(),
  /** Context line snippet surrounding the link. */
  context: z.string(),
  /** Character offset inside `context` where the matched link starts (inclusive). */
  matchStart: z.number().int().nonnegative(),
  /** Character offset inside `context` where the matched link ends (exclusive). */
  matchEnd: z.number().int().nonnegative(),
  /** Exact matched link substring (`[[...]]`, `![[...]]`, `[text](dest)`). */
  rawText: z.string(),
  syntax: NoteBacklinkSyntax,
  isEmbed: z.boolean(),
  heading: z.string().nullable(),
  blockRef: z.string().nullable(),
  displayText: z.string().nullable(),
});
export type NoteBacklinkMatch = z.infer<typeof NoteBacklinkMatch>;

export const NoteBacklinkFileGroup = z.object({
  sourcePath: z.string(),
  sourceTitle: z.string(),
  sourceVersion: z.string(),
  matches: z.array(NoteBacklinkMatch),
});
export type NoteBacklinkFileGroup = z.infer<typeof NoteBacklinkFileGroup>;

export const NoteUnlinkedMentionMatch = z.object({
  /** 1-based line number in the source note. */
  line: z.number().int().positive(),
  context: z.string(),
  matchStart: z.number().int().nonnegative(),
  matchEnd: z.number().int().nonnegative(),
  /** Exact substring matched in the source note (preserving original case). */
  matchedText: z.string(),
  /** Title or frontmatter alias of the target note that matched. */
  matchedTerm: z.string(),
});
export type NoteUnlinkedMentionMatch = z.infer<typeof NoteUnlinkedMentionMatch>;

export const NoteUnlinkedMentionFileGroup = z.object({
  sourcePath: z.string(),
  sourceTitle: z.string(),
  sourceVersion: z.string(),
  matches: z.array(NoteUnlinkedMentionMatch),
});
export type NoteUnlinkedMentionFileGroup = z.infer<typeof NoteUnlinkedMentionFileGroup>;

export const NoteBacklinksResponse = z.object({
  vaultId: z.string(),
  targetPath: z.string(),
  targetTitle: z.string(),
  aliases: z.array(z.string()),
  linkedCount: z.number().int().nonnegative(),
  linkedFileCount: z.number().int().nonnegative(),
  unlinkedCount: z.number().int().nonnegative(),
  unlinkedFileCount: z.number().int().nonnegative(),
  linked: z.array(NoteBacklinkFileGroup),
  unlinked: z.array(NoteUnlinkedMentionFileGroup),
});
export type NoteBacklinksResponse = z.infer<typeof NoteBacklinksResponse>;

/**
 * PA-211 (Notes v2 9): Local link graph neighborhood for a note (incoming
 * backlinks and outgoing links from the PA-193 link index).
 */
export const NoteLocalLinkNode = z.object({
  path: z.string(),
  title: z.string(),
  count: z.number().int().positive(),
});
export type NoteLocalLinkNode = z.infer<typeof NoteLocalLinkNode>;

export const NoteLocalLinksResponse = z.object({
  vaultId: z.string(),
  targetPath: z.string(),
  targetTitle: z.string(),
  incoming: z.array(NoteLocalLinkNode),
  outgoing: z.array(NoteLocalLinkNode),
});
export type NoteLocalLinksResponse = z.infer<typeof NoteLocalLinksResponse>;

export const VaultTagItem = z.object({
  /** Normalized lowercase tag path without leading `#` (e.g. `project/alpha`). */
  tag: z.string(),
  /** Unique note count matching this tag OR any nested subtag (`#tag/*`). */
  count: z.number().int().nonnegative(),
  /** Unique note count carrying this exact tag directly. */
  directCount: z.number().int().nonnegative(),
  /** Total raw occurrences of this tag and its subtags across the vault. */
  occurrenceCount: z.number().int().nonnegative(),
});
export type VaultTagItem = z.infer<typeof VaultTagItem>;

export const VaultTagsResponse = z.object({
  vaultId: z.string(),
  tags: z.array(VaultTagItem),
  filteredTag: z.string().nullable().optional(),
  matchingPaths: z.array(z.string()).optional(),
});
export type VaultTagsResponse = z.infer<typeof VaultTagsResponse>;

export const VaultIndexNoteItem = z.object({
  path: z.string(),
  title: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  isMarkdown: z.boolean(),
  mtimeMs: z.number(),
});
export type VaultIndexNoteItem = z.infer<typeof VaultIndexNoteItem>;

export const VaultIndexNotesResponse = z.object({
  vaultId: z.string(),
  notes: z.array(VaultIndexNoteItem),
});
export type VaultIndexNotesResponse = z.infer<typeof VaultIndexNotesResponse>;

export const NoteRenamePreviewRequest = z.object({
  fromPath: z.string().trim().min(1).max(1024),
  toPath: z.string().trim().min(1).max(1024),
});
export type NoteRenamePreviewRequest = z.infer<typeof NoteRenamePreviewRequest>;

export const NoteRenameLinkSample = z.object({
  line: z.number().int().positive(),
  before: z.string(),
  after: z.string(),
});
export type NoteRenameLinkSample = z.infer<typeof NoteRenameLinkSample>;

export const NoteRenameAffectedNotePreview = z.object({
  path: z.string(),
  linkCount: z.number().int().positive(),
  samples: z.array(NoteRenameLinkSample),
});
export type NoteRenameAffectedNotePreview = z.infer<typeof NoteRenameAffectedNotePreview>;

export const NoteRenamePreviewResponse = z.object({
  fromPath: z.string(),
  toPath: z.string(),
  isDir: z.boolean(),
  movedFileCount: z.number().int().nonnegative(),
  affectedNoteCount: z.number().int().nonnegative(),
  totalLinkUpdates: z.number().int().nonnegative(),
  linkStyle: ObsidianLinkStyle,
  affectedNotes: z.array(NoteRenameAffectedNotePreview),
});
export type NoteRenamePreviewResponse = z.infer<typeof NoteRenamePreviewResponse>;

export const NoteRenameRequest = z.object({
  fromPath: z.string().trim().min(1).max(1024),
  toPath: z.string().trim().min(1).max(1024),
  /** Rewrite inbound links (and outgoing relative markdown links when changing folder). Default true. */
  updateLinks: z.boolean().optional(),
});
export type NoteRenameRequest = z.infer<typeof NoteRenameRequest>;

export const NoteRenameResponse = z.object({
  ok: z.literal(true),
  /** Shared version-store batch ID so one undo reverts the rename and every link rewrite. */
  changeId: z.string(),
  fromPath: z.string(),
  toPath: z.string(),
  isDir: z.boolean(),
  movedFileCount: z.number().int().nonnegative(),
  updatedNotePaths: z.array(z.string()),
  totalLinkUpdates: z.number().int().nonnegative(),
  linkStyle: ObsidianLinkStyle,
  /** Git commit SHA when the vault is a git repo and committed cleanly, else null. */
  commitSha: z.string().nullable(),
});
export type NoteRenameResponse = z.infer<typeof NoteRenameResponse>;

export const NoteRenamePartialRollbackDetail = z.object({
  changeId: z.string(),
  partiallyApplied: z.literal(true),
  fromPath: z.string(),
  toPath: z.string(),
  isDir: z.boolean(),
  rolledBackPaths: z.array(z.string()),
  skippedRollbackConflicts: z.array(UndoTurnConflict),
  rollbackError: z.string().nullable(),
  causeCode: z.string(),
  causeMessage: z.string(),
  conflict: NoteVersionConflictDetail.optional(),
});
export type NoteRenamePartialRollbackDetail = z.infer<typeof NoteRenamePartialRollbackDetail>;

export const UndoVaultChangeRequest = z.object({
  confirmConflicts: z.boolean().optional(),
});
export type UndoVaultChangeRequest = z.infer<typeof UndoVaultChangeRequest>;

export const UndoVaultChangeResponse = z.object({
  ok: z.boolean(),
  changeId: z.string(),
  restoredPaths: z.array(z.string()),
  skippedConflicts: z.array(UndoTurnConflict),
  commitSha: z.string().nullable(),
});
export type UndoVaultChangeResponse = z.infer<typeof UndoVaultChangeResponse>;

/**
 * PA-194 (Notes 7): Response from `POST /api/notes/vaults/:id/attachments`
 * after landing a pasted or dropped image into the vault's `.obsidian/app.json`
 * `attachmentFolderPath` through PA-136's attachment landing rules.
 */
export const NoteAttachmentUploadResponse = z.object({
  /** Vault-relative POSIX path where the attachment landed. */
  path: z.string(),
  /** Unique sanitized basename written to disk. */
  name: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  /** Ready-to-insert Obsidian embed syntax respecting `.obsidian/app.json`. */
  embedText: z.string(),
});
export type NoteAttachmentUploadResponse = z.infer<typeof NoteAttachmentUploadResponse>;

/**
 * PA-196 (Notes 9): Hub-level cross-machine Notes search DTOs, shared between
 * `apps/hub` (`POST /api/hub/notes/search`) and `apps/web` (Hub Notes search
 * UI). Strictly read-only — no write DTO exists at the Hub layer.
 */
export const HubNotesSearchRequest = z.object({
  query: z.string().trim().min(1).max(2000),
  /** Optional subset of Hub host ids; omitted/empty searches every enabled host. */
  hosts: z.array(HubHostId).max(50).optional(),
  /** Optional subset of vault names or ids; omitted/empty searches all vaults on each host. */
  vaults: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  /** Maximum merged results across hosts (default 20, max 50). */
  limit: z.number().int().min(1).max(50).optional(),
});
export type HubNotesSearchRequest = z.infer<typeof HubNotesSearchRequest>;

export const HubNotesSearchHit = z.object({
  /** Hub registry host id (e.g. `dev01`). */
  host: z.string(),
  /** Human-readable host label registered on the Hub. */
  hostLabel: z.string(),
  /** Vault id on that host (for deep links and proxied API calls). */
  vaultId: z.string(),
  /** Human-readable vault label (`doc_workspaces.name`). */
  vault: z.string(),
  path: z.string(),
  kind: DocFileKind,
  version: z.string(),
  ordinal: z.number().int().nonnegative(),
  location: z.string(),
  snippet: z.string(),
  /** Relevance score normalized to `[0, 1]`. */
  score: z.number().min(0).max(1),
  matchType: DocSearchMatchType,
  /** Hub-origin deep link `/#/h/<hostId>/notes/<vaultId>/<path>` opening the note via the proxy. */
  deepLink: z.string(),
  /** PA-205: Optional resolved icon for this note. */
  icon: ResolvedVaultIcon.nullable().optional(),
  /** PA-298: Optional parsed ink notebook hit metadata (page, groupId, date, context). */
  inkMatch: NoteSearchInkMatch.optional(),
});
export type HubNotesSearchHit = z.infer<typeof HubNotesSearchHit>;

export const HubNotesSearchUnsupportedHost = z.object({
  host: z.string(),
  label: z.string(),
  reason: z.string(),
});
export type HubNotesSearchUnsupportedHost = z.infer<typeof HubNotesSearchUnsupportedHost>;

export const HubNotesSearchErrorHost = z.object({
  host: z.string(),
  label: z.string(),
  error: z.string(),
});
export type HubNotesSearchErrorHost = z.infer<typeof HubNotesSearchErrorHost>;

export const HubNotesSearchHostStatus = z.object({
  host: z.string(),
  label: z.string(),
  status: z.enum(['ok', 'unsupported', 'error']),
  hitCount: z.number().int().nonnegative(),
  vaultsSearched: z.array(NoteSearchVaultSummary).optional(),
  reason: z.string().optional(),
});
export type HubNotesSearchHostStatus = z.infer<typeof HubNotesSearchHostStatus>;

export const HubNotesSearchResponse = z.object({
  query: z.string(),
  results: z.array(HubNotesSearchHit),
  unsupported: z.array(HubNotesSearchUnsupportedHost),
  errors: z.array(HubNotesSearchErrorHost),
  hostsSearched: z.array(HubNotesSearchHostStatus),
});
export type HubNotesSearchResponse = z.infer<typeof HubNotesSearchResponse>;

/**
 * PA-195 (Notes 8) & PA-206 (Notes v2 4): Quick capture into today's daily
 * note, the vault's inbox folder (`doc_workspaces.inbox_dir`), or a quick task
 * (into a Kanban board lane or today's daily note under a configurable heading).
 * Optional attachments ride through PA-136's staging endpoint
 * (`POST /api/attachments`) and land into `.obsidian/app.json`'s attachment
 * folder on submit.
 */
export const NoteCaptureTarget = z.enum(['daily', 'inbox', 'task']);
export type NoteCaptureTarget = z.infer<typeof NoteCaptureTarget>;

export const NoteCaptureTaskDestination = z.enum(['board', 'daily']);
export type NoteCaptureTaskDestination = z.infer<typeof NoteCaptureTaskDestination>;

export const NoteCaptureRequest = z
  .object({
    target: NoteCaptureTarget,
    /**
     * Optional client-generated idempotency key (e.g. UUID). When supplied,
     * retrying the same capture after a timeout returns the original result
     * without duplicating the append or failing on already-consumed staged
     * attachment IDs.
     */
    captureId: z.string().trim().min(8).max(128).optional(),
    /** Captured markdown/plain text body (may be empty if at least one attachment is provided for daily/inbox). */
    text: z.string().max(LIMITS.maxInputChars).default(''),
    /** Optional note title for `inbox` captures; ignored for `daily` and `task` captures. */
    title: z.string().trim().max(120).optional(),
    /** PA-206: Quick task destination (`board` or `daily`); used when `target === 'task'`. */
    taskDestination: NoteCaptureTaskDestination.optional(),
    /** PA-206: Vault-relative path to the Kanban board when `target === 'task'` and `taskDestination === 'board'`. */
    boardPath: z.string().trim().min(1).max(1024).optional(),
    /** PA-206: Target lane title on `boardPath`; defaults to first non-complete lane when omitted. */
    boardLane: z.string().trim().min(1).max(200).optional(),
    /** PA-206: Optional heading override for daily-note quick tasks (falls back to `vault.json` `quickTask.dailyHeading` or `## Tasks`). */
    dailyHeading: z.string().trim().min(1).max(200).optional(),
    /** PA-206: Optional ISO due date (`YYYY-MM-DD`) written as Dataview `[due:: YYYY-MM-DD]`. */
    due: IsoDateString.optional(),
    /** PA-206: Optional task priority written as Dataview `[priority:: <level>]`. */
    priority: TaskPriority.optional(),
    /** Optional PA-136 staged attachment IDs from `POST /api/attachments`. */
    attachmentIds: z.array(z.string().min(1).max(128)).max(LIMITS.maxAttachmentsPerPrompt).optional(),
    /** Optional client IANA timezone (e.g. `America/Los_Angeles`) so daily note date/time match the phone. */
    timeZone: z.string().trim().min(1).max(100).optional(),
    /** Optional fallback offset in minutes east of UTC (`-new Date().getTimezoneOffset()`). */
    timezoneOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.target === 'task') {
      if (data.text.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Quick task requires non-empty task text.',
          path: ['text'],
        });
      }
      const dest = data.taskDestination ?? (data.boardPath ? 'board' : 'daily');
      if (dest === 'board' && (!data.boardPath || data.boardPath.trim().length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Board task capture requires a boardPath.',
          path: ['boardPath'],
        });
      }
      return;
    }
    if (data.text.trim().length === 0 && (data.attachmentIds === undefined || data.attachmentIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Capture requires text or at least one attachment.',
      });
    }
  });
export type NoteCaptureRequest = z.infer<typeof NoteCaptureRequest>;

export const NoteCaptureLandedAttachment = z.object({
  /** Vault-relative POSIX path where the attachment landed. */
  path: z.string(),
  /** Unique sanitized basename written to disk. */
  name: z.string(),
  size: z.number().int().nonnegative(),
  /** Obsidian embed syntax inserted into the capture (`![[...]]` or markdown link). */
  embedText: z.string(),
});
export type NoteCaptureLandedAttachment = z.infer<typeof NoteCaptureLandedAttachment>;

export const NoteCaptureResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  target: NoteCaptureTarget,
  /** Vault-relative POSIX path of today's daily note or the newly created inbox note. */
  path: z.string(),
  /** True when the file was newly created (inbox note, or missing daily note). */
  created: z.boolean(),
  /** True when a missing daily note was initialized from `.obsidian/daily-notes.json`'s template. */
  createdFromTemplate: z.boolean(),
  /** New SHA-256 content version after the capture write. */
  version: z.string(),
  /** Number of optimistic-concurrency retries performed on stale `baseVersion` or concurrent create. */
  retries: z.number().int().nonnegative(),
  /** Attachments landed into the vault's attachment folder and embedded in the capture. */
  attachments: z.array(NoteCaptureLandedAttachment),
  /** Snapshot of the vault's sync status after triggering post-capture sync (when available). */
  syncStatus: VaultSyncStatus.optional(),
  /** True when this response was replayed from a previously completed capture with the same `captureId`. */
  deduplicated: z.boolean().optional(),
  /** PA-206: Target Kanban lane title when `target === 'task'` landed in a board. */
  boardLane: z.string().optional(),
  /** PA-206: Target heading when `target === 'task'` landed in today's daily note. */
  dailyHeading: z.string().optional(),
});
export type NoteCaptureResponse = z.infer<typeof NoteCaptureResponse>;

/**
 * PA-327 (Notes Knowledge Studio, Phase 1): Idempotent starter scaffold
 * request & response DTOs for `POST /api/notes/vaults/:id/knowledge/scaffold`.
 */
export const KnowledgeScaffoldPreset = z.enum(['ml-engineering', 'general']);
export type KnowledgeScaffoldPreset = z.infer<typeof KnowledgeScaffoldPreset>;

export const ScaffoldKnowledgeVaultRequest = z.object({
  preset: KnowledgeScaffoldPreset.default('ml-engineering'),
  enableKnowledgeConfig: z.boolean().default(true),
});
export type ScaffoldKnowledgeVaultRequest = z.infer<typeof ScaffoldKnowledgeVaultRequest>;

export const ScaffoldKnowledgeVaultResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  preset: KnowledgeScaffoldPreset,
  /** Vault-relative paths newly created during this scaffold run (folders carry a trailing "/"). */
  createdPaths: z.array(z.string()),
  /** Vault-relative paths that already existed and were left untouched. */
  skippedPaths: z.array(z.string()),
  /** True when `.pocketagent-notes/vault.json` was created or updated to enable Knowledge Studio. */
  configUpdated: z.boolean(),
  /** Scoped git sync commit SHA when the vault is a git repo and changes were committed, else null. */
  commitSha: z.string().nullable(),
});
export type ScaffoldKnowledgeVaultResponse = z.infer<typeof ScaffoldKnowledgeVaultResponse>;

/**
 * PA-330 (Notes Knowledge Studio, Phase 4): SSRF-safe URL & arXiv paper clipper
 * DTOs for `POST /api/notes/vaults/:id/clip`.
 */
export const ClipUrlSourceTier = z.enum(['primary', 'commentary']);
export type ClipUrlSourceTier = z.infer<typeof ClipUrlSourceTier>;

export const ClipUrlExtractor = z.enum([
  'firecrawl',
  'arxiv_pdf',
  'readability',
  'browser_dom',
  'browser_selection',
]);
export type ClipUrlExtractor = z.infer<typeof ClipUrlExtractor>;

export const ClipUrlRequest = z.object({
  url: z
    .string()
    .trim()
    .min(1, 'URL is required.')
    .max(2048, 'URL exceeds maximum length of 2048 characters.')
    .superRefine((raw, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'URL must be a valid http:// or https:// URL.',
        });
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Only http:// and https:// URLs are supported.',
        });
        return;
      }
      if (!parsed.hostname) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'URL must include a hostname.',
        });
      }
    }),
  /** Optional vault-relative target folder (overrides `vault.json` `knowledge.folders.raw` / `'raw'`). */
  folder: z
    .string()
    .superRefine((raw, ctx) => {
      const check = validateVaultKnowledgeFolderPath(raw, 'folder');
      if (!check.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.error,
        });
      }
    })
    .optional(),
  /** Source authority classification written into YAML frontmatter (`source_tier`). */
  sourceTier: ClipUrlSourceTier.optional(),
  /** Optional short user note ("why I saved this") included in the clipped Markdown note. */
  note: z.string().trim().max(2000).optional(),
});
export type ClipUrlRequest = z.infer<typeof ClipUrlRequest>;

export const ClipUrlResponse = z.object({
  /** Vault-relative POSIX path where the clipped (or deduplicated existing) note lives. */
  path: z.string(),
  /** Extracted or existing note title. */
  title: z.string(),
  /** True when the canonical URL already existed in the vault and no duplicate file was written. */
  deduplicated: z.boolean(),
  /** Word count of the clipped Markdown body. */
  wordCount: z.number().int().nonnegative(),
  /** Extraction pipeline that produced the clipped note. */
  extractor: ClipUrlExtractor,
  /** Optional snapshot of vault git sync status after triggering post-clip sync. */
  syncStatus: VaultSyncStatus.optional(),
});
export type ClipUrlResponse = z.infer<typeof ClipUrlResponse>;

/**
 * PA-329 (Notes Knowledge Studio, Phase 3): Derived vault health & systematic
 * learning progress DTOs (`GET /api/notes/vaults/:id/health`,
 * `GET /api/notes/vaults/:id/learning/status`, and
 * `PATCH /api/notes/vaults/:id/learning/mastery`).
 */

/** Mastery level `0..4`: 0 Unseen, 1 Intuition, 2 Core Mechanics, 3 Applied/Coded, 4 Teach-ready. */
export const NOTE_MASTERY_MIN = 0 as const;
export const NOTE_MASTERY_MAX = 4 as const;
/** Minimum prerequisite mastery required to mark a prerequisite `met` and unlock dependents. */
export const NOTE_MASTERY_PREREQ_THRESHOLD = 2 as const;
/** Minimum lesson mastery counted in `masteredCount` (levels 1..2 count as `inProgressCount`). */
export const NOTE_MASTERY_MASTERED_THRESHOLD = 3 as const;

export const NoteMasteryLevel = z.number().int().min(NOTE_MASTERY_MIN).max(NOTE_MASTERY_MAX);
export type NoteMasteryLevel = z.infer<typeof NoteMasteryLevel>;

export const VaultHealthQuery = z.object({
  /** Optional vault-relative folder/path prefix filter (e.g. `"wiki"`). */
  prefix: z.string().trim().max(1024).optional(),
  /** Age threshold in days for `staleNotes` (defaults to `vault.json` `knowledge.staleDays` or `90`). */
  staleDays: z.number().int().min(1).max(3650).optional(),
  /** Maximum entries returned per diagnostic list (default `50`, max `500`). */
  limit: z.number().int().min(1).max(500).optional(),
});
export type VaultHealthQuery = z.infer<typeof VaultHealthQuery>;

export const VaultHealthOrphanItem = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  mtimeMs: z.number(),
  outboundCount: z.number().int().nonnegative(),
});
export type VaultHealthOrphanItem = z.infer<typeof VaultHealthOrphanItem>;

export const VaultHealthUnresolvedLinkItem = z.object({
  /** Unresolved raw link target (grouped case-insensitively). */
  target: z.string(),
  /** Total broken link occurrences pointing at `target`. */
  count: z.number().int().positive(),
  /** Unique referencing note paths (sorted ascending). */
  sources: z.array(z.string()),
});
export type VaultHealthUnresolvedLinkItem = z.infer<typeof VaultHealthUnresolvedLinkItem>;

export const VaultHealthDeadEndItem = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  inboundCount: z.number().int().nonnegative(),
  mtimeMs: z.number(),
});
export type VaultHealthDeadEndItem = z.infer<typeof VaultHealthDeadEndItem>;

export const VaultHealthStaleBasis = z.enum(['last_verified', 'mtime']);
export type VaultHealthStaleBasis = z.infer<typeof VaultHealthStaleBasis>;

export const VaultHealthStaleNoteItem = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  lastVerified: IsoDateString.nullable(),
  mtimeMs: z.number(),
  ageDays: z.number().int().nonnegative(),
  basis: VaultHealthStaleBasis,
});
export type VaultHealthStaleNoteItem = z.infer<typeof VaultHealthStaleNoteItem>;

export const VaultHealthUningestedRawItem = z.object({
  path: z.string(),
  title: z.string(),
  sourceUrl: z.string().nullable(),
  sourceTier: z.string().nullable(),
  mtimeMs: z.number(),
});
export type VaultHealthUningestedRawItem = z.infer<typeof VaultHealthUningestedRawItem>;

export const VaultHealthHubItem = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  inboundCount: z.number().int().positive(),
  outboundCount: z.number().int().nonnegative(),
});
export type VaultHealthHubItem = z.infer<typeof VaultHealthHubItem>;

export const VaultHealthStats = z.object({
  totalNotes: z.number().int().nonnegative(),
  totalLinks: z.number().int().nonnegative(),
  resolvedLinks: z.number().int().nonnegative(),
  unresolvedLinkCount: z.number().int().nonnegative(),
  unresolvedTargetCount: z.number().int().nonnegative(),
  orphanCount: z.number().int().nonnegative(),
  deadEndCount: z.number().int().nonnegative(),
  staleCount: z.number().int().nonnegative(),
  uningestedRawCount: z.number().int().nonnegative(),
  hubCount: z.number().int().nonnegative(),
});
export type VaultHealthStats = z.infer<typeof VaultHealthStats>;

export const VaultHealthResponse = z.object({
  vaultId: z.string(),
  prefix: z.string().nullable(),
  staleDays: z.number().int().positive(),
  limit: z.number().int().positive(),
  generatedAt: z.number().int(),
  stats: VaultHealthStats,
  orphans: z.array(VaultHealthOrphanItem),
  unresolvedLinks: z.array(VaultHealthUnresolvedLinkItem),
  deadEnds: z.array(VaultHealthDeadEndItem),
  staleNotes: z.array(VaultHealthStaleNoteItem),
  uningestedRaw: z.array(VaultHealthUningestedRawItem),
  hubs: z.array(VaultHealthHubItem),
});
export type VaultHealthResponse = z.infer<typeof VaultHealthResponse>;

export const VaultLearningStatusQuery = z.object({
  /** Optional vault-relative note path or wikilink target to populate `noteContext`. */
  path: z.string().trim().min(1).max(1024).optional(),
  /** Optional reference ISO date (`YYYY-MM-DD`, defaults to today UTC) for due/overdue review status. */
  asOf: IsoDateString.optional(),
});
export type VaultLearningStatusQuery = z.infer<typeof VaultLearningStatusQuery>;

export const LearningPrereqStatus = z.object({
  /** Raw prerequisite target string from YAML frontmatter `prereqs` (or wikilink). */
  target: z.string(),
  /** Resolved vault-relative path, or `null` when missing/broken. */
  resolvedPath: z.string().nullable(),
  /** Display title of the resolved prerequisite note (or derived from `target` if unresolved). */
  title: z.string(),
  /** Current mastery (`0..4`) of the resolved prerequisite note, or `null` when absent/unresolved. */
  mastery: NoteMasteryLevel.nullable(),
  /** True when the prerequisite resolves to a note with `mastery >= 2`. */
  met: z.boolean(),
});
export type LearningPrereqStatus = z.infer<typeof LearningPrereqStatus>;

export const LearningLessonStatus = z.object({
  path: z.string(),
  title: z.string(),
  track: z.string(),
  trackTitle: z.string(),
  order: z.number().int().nullable(),
  mastery: NoteMasteryLevel,
  lastReviewed: IsoDateString.nullable(),
  nextReview: IsoDateString.nullable(),
  /** True when `nextReview` is set and `<= asOf`. */
  due: z.boolean(),
  /** Positive days past `nextReview` when overdue (`0` if due today or not due). */
  overdueDays: z.number().int().nonnegative(),
  /** True when every prerequisite in `prereqs` has `met === true` (vacuously true when empty). */
  unlocked: z.boolean(),
  prereqs: z.array(LearningPrereqStatus),
});
export type LearningLessonStatus = z.infer<typeof LearningLessonStatus>;

export const LearningTrackStatus = z.object({
  track: z.string(),
  trackTitle: z.string(),
  total: z.number().int().nonnegative(),
  /** Lessons with `mastery >= 3` (Applied/Coded or Teach-ready). */
  masteredCount: z.number().int().nonnegative(),
  /** Lessons with `mastery` in `1..2` (Intuition or Core Mechanics). */
  inProgressCount: z.number().int().nonnegative(),
  lessons: z.array(LearningLessonStatus),
});
export type LearningTrackStatus = z.infer<typeof LearningTrackStatus>;

export const LearningLinkedNoteSummary = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  lastVerified: IsoDateString.nullable(),
});
export type LearningLinkedNoteSummary = z.infer<typeof LearningLinkedNoteSummary>;

export const LearningNoteContext = z.object({
  path: z.string(),
  title: z.string(),
  docType: z.string().nullable(),
  track: z.string().nullable(),
  trackTitle: z.string().nullable(),
  order: z.number().int().nullable(),
  mastery: NoteMasteryLevel.nullable(),
  lastReviewed: IsoDateString.nullable(),
  nextReview: IsoDateString.nullable(),
  due: z.boolean(),
  overdueDays: z.number().int().nonnegative(),
  unlocked: z.boolean(),
  /** Resolved statuses for prerequisites declared in this note's YAML frontmatter `prereqs`. */
  prereqs: z.array(LearningPrereqStatus),
  /** Curriculum lessons whose `prereqs` resolve to this note. */
  dependentLessons: z.array(LearningLinkedNoteSummary),
  /** Linked trend/wiki/other non-lesson pages referencing this note. */
  referencingPages: z.array(LearningLinkedNoteSummary),
  /** Curriculum lessons linked from this note (frontmatter `prereqs` + body wikilinks) for Wiki → Curriculum bridges. */
  referencedLessons: z.array(LearningPrereqStatus),
});
export type LearningNoteContext = z.infer<typeof LearningNoteContext>;

export const VaultLearningStats = z.object({
  trackCount: z.number().int().nonnegative(),
  totalLessons: z.number().int().nonnegative(),
  masteredCount: z.number().int().nonnegative(),
  inProgressCount: z.number().int().nonnegative(),
  unseenCount: z.number().int().nonnegative(),
  dueCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  unlockedNextCount: z.number().int().nonnegative(),
});
export type VaultLearningStats = z.infer<typeof VaultLearningStats>;

export const VaultLearningStatusResponse = z.object({
  vaultId: z.string(),
  asOf: IsoDateString,
  stats: VaultLearningStats,
  tracks: z.array(LearningTrackStatus),
  dueForReview: z.array(LearningLessonStatus),
  unlockedNext: z.array(LearningLessonStatus),
  noteContext: LearningNoteContext.optional(),
});
export type VaultLearningStatusResponse = z.infer<typeof VaultLearningStatusResponse>;

export const UpdateNoteMasteryRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  mastery: NoteMasteryLevel,
  /** Optional ISO review date (`YYYY-MM-DD`), or `null` to clear; omitting preserves existing value. */
  lastReviewed: IsoDateString.nullable().optional(),
  /** Optional ISO next-review date (`YYYY-MM-DD`), or `null` to clear; omitting preserves existing value. */
  nextReview: IsoDateString.nullable().optional(),
  /** Optional SHA-256 content version from last read; stale writes are refused with 409 `version_conflict`. */
  baseVersion: z.string().trim().min(8).max(128).optional(),
});
export type UpdateNoteMasteryRequest = z.infer<typeof UpdateNoteMasteryRequest>;

export const UpdateNoteMasteryResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  path: z.string(),
  version: z.string(),
  mastery: NoteMasteryLevel,
  lastReviewed: IsoDateString.nullable(),
  nextReview: IsoDateString.nullable(),
  unchanged: z.boolean().optional(),
  versionId: z.string().optional(),
  syncStatus: VaultSyncStatus.optional(),
});
export type UpdateNoteMasteryResponse = z.infer<typeof UpdateNoteMasteryResponse>;

/**
 * PA-331 (Notes Knowledge Studio, Phase 5): Deterministic feed scout engine
 * DTOs (`POST /api/notes/vaults/:id/feeds/fetch` and
 * `POST /api/notes/vaults/:id/feeds/test`).
 */
export const MAX_FEED_SCOUT_SINCE_HOURS = 24 * 90; // 90 days (matches note_feed_seen retention)
export const MAX_FEED_TEST_ITEMS = 5;

export const FetchVaultFeedsRequest = z.object({
  /** Optional subset of source IDs from `vault.json` `knowledge.sources` (defaults to all enabled sources). */
  sourceIds: z
    .array(z.string().trim().min(1).max(120))
    .max(MAX_VAULT_KNOWLEDGE_SOURCES)
    .optional(),
  /** Record newly returned items in `note_feed_seen` (default `true`). Pass `false` to preview without writing. */
  markSeen: z.boolean().optional(),
  /** Optional recency window in hours; items with a known `publishedAt` older than `now - sinceHours` are skipped. */
  sinceHours: z.number().finite().positive().max(MAX_FEED_SCOUT_SINCE_HOURS).optional(),
});
export type FetchVaultFeedsRequest = z.infer<typeof FetchVaultFeedsRequest>;

export const VaultFeedItem = z.object({
  sourceId: z.string(),
  sourceName: z.string(),
  sourceKind: VaultKnowledgeSourceKind,
  tier: VaultKnowledgeSourceTier,
  authority: VaultKnowledgeSourceAuthority,
  /** Stable deduplication key within the source (guid/id, canonical arXiv ID, HF paper ID, HN objectID, or canonical URL). */
  itemKey: z.string(),
  title: z.string(),
  /** Canonicalized item URL (used for linking and cross-dedup against clipped notes). */
  url: z.string(),
  /** Optional PDF URL (e.g. arXiv `https://arxiv.org/pdf/<id>.pdf`). */
  pdfUrl: z.string().nullable().optional(),
  /** Optional canonical arXiv identifier (e.g. `2501.12345`). */
  arxivId: z.string().nullable().optional(),
  /** Optional author list (arXiv authors, RSS author/dc:creator, HN author). */
  authors: z.array(z.string()).optional(),
  /** Optional ISO-8601 UTC publication/update timestamp when present in the feed. */
  publishedAt: z.string().nullable(),
  /** Plain-text sanitized excerpt/abstract (bounded length). */
  summary: z.string(),
  /** Optional engagement score (HF Daily Papers upvotes, HN points). */
  score: z.number().int().nonnegative().nullable().optional(),
  /** Optional comment count (e.g. HN `num_comments`, HF `numComments`). */
  commentCount: z.number().int().nonnegative().nullable().optional(),
  /** Optional discussion URL (e.g. HN `https://news.ycombinator.com/item?id=...` or HF paper page). */
  discussionUrl: z.string().nullable().optional(),
  /** PA-340: Optional normalized tags/categories (JSON Feed 1.1 `tags[]`, RSS/Atom `<category>`). */
  tags: z.array(z.string()).optional(),
});
export type VaultFeedItem = z.infer<typeof VaultFeedItem>;

export const VaultFeedSourceError = z.object({
  sourceId: z.string(),
  sourceName: z.string().optional(),
  sourceKind: VaultKnowledgeSourceKind.optional(),
  error: z.string(),
  /** PA-340: True when upstream returned `401`, `503` + `X-Bridge-Auth-Required: 1`, or `{ error: "auth_required" }`. */
  authRequired: z.boolean().optional(),
  /** PA-340: Optional operator-configured `adminUrl` for re-authentication when `authRequired` is true. */
  adminUrl: z.string().nullable().optional(),
});
export type VaultFeedSourceError = z.infer<typeof VaultFeedSourceError>;

export const VaultFeedGroupedItems = z.object({
  vip: z.object({
    primary: z.array(VaultFeedItem),
    commentary: z.array(VaultFeedItem),
  }),
  triage: z.object({
    primary: z.array(VaultFeedItem),
    commentary: z.array(VaultFeedItem),
  }),
});
export type VaultFeedGroupedItems = z.infer<typeof VaultFeedGroupedItems>;

export const FetchVaultFeedsResponse = z.object({
  vaultId: z.string(),
  fetchedAt: z.number().int(),
  sourcesChecked: z.number().int().nonnegative(),
  markedSeen: z.boolean(),
  dedupedCount: z.number().int().nonnegative(),
  items: z.array(VaultFeedItem),
  grouped: VaultFeedGroupedItems,
  errors: z.array(VaultFeedSourceError),
});
export type FetchVaultFeedsResponse = z.infer<typeof FetchVaultFeedsResponse>;

export const TestVaultFeedSource = z
  .object({
    id: z
      .string()
      .trim()
      .regex(
        VAULT_KNOWLEDGE_SOURCE_ID_RE,
        'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
      )
      .default('preview'),
    name: z.string().trim().min(1).max(160).default('Preview Source'),
    kind: VaultKnowledgeSourceKind,
    urlOrQuery: z.string().trim().min(1).max(2048),
    tier: VaultKnowledgeSourceTier.default('triage'),
    authority: VaultKnowledgeSourceAuthority.optional(),
    maxItemsPerFetch: z
      .number()
      .int()
      .min(1)
      .max(MAX_VAULT_KNOWLEDGE_SOURCE_ITEMS_PER_FETCH)
      .default(MAX_FEED_TEST_ITEMS),
    enabled: z.boolean().default(true),
    adminUrl: z.string().trim().min(1).max(2048).optional(),
  })
  .superRefine((src, ctx) => {
    const check = validateKnowledgeSourceUrlOrQuery(src.kind, src.urlOrQuery);
    if (!check.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.error,
        path: ['urlOrQuery'],
      });
    }
    if (src.adminUrl !== undefined) {
      const adminCheck = validateKnowledgeSourceAdminUrl(src.adminUrl);
      if (!adminCheck.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: adminCheck.error,
          path: ['adminUrl'],
        });
      }
    }
  });
export type TestVaultFeedSource = z.infer<typeof TestVaultFeedSource>;

export const TestVaultFeedRequest = z.object({
  source: TestVaultFeedSource,
  sinceHours: z.number().finite().positive().max(MAX_FEED_SCOUT_SINCE_HOURS).optional(),
});
export type TestVaultFeedRequest = z.infer<typeof TestVaultFeedRequest>;

export const TestVaultFeedResponse = z.object({
  ok: z.boolean(),
  vaultId: z.string(),
  fetchedAt: z.number().int(),
  source: VaultKnowledgeSource,
  items: z.array(VaultFeedItem),
  error: z.string().nullable(),
  /** PA-340: True when upstream requires authentication or sidecar re-login. */
  authRequired: z.boolean().optional(),
  /** PA-340: Optional operator-configured `adminUrl` for re-authentication. */
  adminUrl: z.string().nullable().optional(),
});
export type TestVaultFeedResponse = z.infer<typeof TestVaultFeedResponse>;

/**
 * PA-340: Encrypted per-source bearer token management DTOs (`PUT` / `DELETE`
 * `/api/notes/vaults/:id/feeds/sources/:sourceId/secret`) and source metadata
 * summary (`GET /api/notes/vaults/:id/feeds/sources`). Write-only: no reveal
 * route exists, and plaintext tokens are never returned or persisted in
 * `vault.json`.
 */
export const MAX_FEED_AUTH_TOKEN_CHARS = 4096;

const FEED_TOKEN_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

export const SetVaultFeedSourceSecretRequest = z
  .object({
    token: z
      .string()
      .trim()
      .min(1, 'Bearer token is required.')
      .max(
        MAX_FEED_AUTH_TOKEN_CHARS,
        `Bearer token exceeds maximum length of ${MAX_FEED_AUTH_TOKEN_CHARS} characters.`,
      ),
  })
  .superRefine((data, ctx) => {
    if (FEED_TOKEN_CONTROL_CHARS_RE.test(data.token)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Bearer token must not contain control characters or newlines.',
        path: ['token'],
      });
    }
  });
export type SetVaultFeedSourceSecretRequest = z.infer<typeof SetVaultFeedSourceSecretRequest>;

export const SetVaultFeedSourceSecretResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  sourceId: z.string(),
  hasAuthToken: z.literal(true),
  updatedAt: z.number().int(),
});
export type SetVaultFeedSourceSecretResponse = z.infer<typeof SetVaultFeedSourceSecretResponse>;

export const DeleteVaultFeedSourceSecretResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  sourceId: z.string(),
  hasAuthToken: z.literal(false),
  deleted: z.boolean(),
});
export type DeleteVaultFeedSourceSecretResponse = z.infer<
  typeof DeleteVaultFeedSourceSecretResponse
>;

export const VaultFeedSourceSummary = VaultKnowledgeSourceBase.extend({
  hasAuthToken: z.boolean(),
  tokenOriginMismatch: z.boolean().optional(),
});
export type VaultFeedSourceSummary = z.infer<typeof VaultFeedSourceSummary>;

export const VaultFeedSourcesResponse = z.object({
  vaultId: z.string(),
  encryptionAvailable: z.boolean(),
  sources: z.array(VaultFeedSourceSummary),
});
export type VaultFeedSourcesResponse = z.infer<typeof VaultFeedSourcesResponse>;

/**
 * PA-332: Explicitly marks previously scouted feed items as seen in
 * `note_feed_seen` ONLY after the UI has durably saved them to a digest file,
 * so navigating away or encountering a save error never silently discards
 * unseen feed items.
 *
 * Clients chunk large scout batches (e.g. <= 200 items / <= 256 KiB per call)
 * against the server's per-request cap (`MAX_MARK_FEED_SEEN_ITEMS = 500`).
 * `url` and `title` are optional: `itemKey` alone uniquely deduplicates per
 * source, and oversized URLs (`> MAX_MARK_FEED_SEEN_URL_CHARS`) are stored as
 * `''` so a single long external feed URL can never reject an entire batch.
 */
export const MAX_MARK_FEED_SEEN_ITEMS = 500;
export const MAX_MARK_FEED_SEEN_ITEM_KEY_CHARS = 512;
export const MAX_MARK_FEED_SEEN_TITLE_CHARS = 300;
export const MAX_MARK_FEED_SEEN_URL_CHARS = 2048;
export const MAX_MARK_FEED_SEEN_TITLE_INPUT_CHARS = 4096;
export const MAX_MARK_FEED_SEEN_URL_INPUT_CHARS = 16_384;

export const MarkVaultFeedSeenItem = z.object({
  sourceId: z
    .string()
    .trim()
    .regex(
      VAULT_KNOWLEDGE_SOURCE_ID_RE,
      'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
    ),
  itemKey: z.string().trim().min(1).max(MAX_MARK_FEED_SEEN_ITEM_KEY_CHARS),
  title: z.string().trim().max(MAX_MARK_FEED_SEEN_TITLE_INPUT_CHARS).optional(),
  url: z.string().trim().max(MAX_MARK_FEED_SEEN_URL_INPUT_CHARS).optional(),
});
export type MarkVaultFeedSeenItem = z.infer<typeof MarkVaultFeedSeenItem>;

export const MarkVaultFeedsSeenRequest = z.object({
  items: z.array(MarkVaultFeedSeenItem).max(MAX_MARK_FEED_SEEN_ITEMS),
});
export type MarkVaultFeedsSeenRequest = z.infer<typeof MarkVaultFeedsSeenRequest>;

export const MarkVaultFeedsSeenResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  markedCount: z.number().int().nonnegative(),
});
export type MarkVaultFeedsSeenResponse = z.infer<typeof MarkVaultFeedsSeenResponse>;

/**
 * PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue, resumable
 * backfill / incremental sync, generic JSON Feed 1.1 push ingest, bulk triage
 * updates, and optional batched LLM pre-classifier DTOs.
 */
export const DEFAULT_IMPORT_SYNC_MAX_PAGES = 5;
export const MAX_IMPORT_SYNC_PAGES = 20;
export const MAX_IMPORT_PUSH_ITEMS = 200;
export const MAX_IMPORT_PUSH_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMPORT_LIST_LIMIT = 50;
export const MAX_IMPORT_LIST_LIMIT = 200;
export const MAX_IMPORT_BATCH_IDS = 500;
export const DEFAULT_IMPORT_CLASSIFY_BATCH_SIZE = 25;
export const MAX_IMPORT_CLASSIFY_BATCH_SIZE = 25;
export const DEFAULT_IMPORT_CLASSIFY_MAX_ITEMS = 100;
export const MAX_IMPORT_CLASSIFY_ITEMS_PER_REQUEST = 250;
export const MAX_IMPORT_CLASSIFY_EXCERPT_CHARS = 400;
export const MAX_IMPORT_CLASSIFY_REASON_CHARS = 240;

export const VaultImportItemStatus = z.enum([
  'pending',
  'approved',
  'imported',
  'skipped',
  'deleted_upstream',
]);
export type VaultImportItemStatus = z.infer<typeof VaultImportItemStatus>;

export const VaultImportSyncMode = z.enum(['incremental', 'backfill']);
export type VaultImportSyncMode = z.infer<typeof VaultImportSyncMode>;

export const VaultImportItem = z.object({
  id: z.string(),
  vaultId: z.string(),
  sourceId: z.string(),
  externalId: z.string(),
  canonicalUrl: z.string(),
  collectionName: z.string(),
  itemType: z.string(),
  title: z.string(),
  author: z.string(),
  voteupCount: z.number().int().nullable(),
  publishedAt: z.string().nullable(),
  excerpt: z.string(),
  outboundUrls: z.array(z.string()),
  outboundHosts: z.array(z.string()),
  status: VaultImportItemStatus,
  proposedCategory: z.string().nullable(),
  chosenCategory: z.string().nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  reason: z.string().nullable(),
  landedPath: z.string().nullable(),
  hasRawHtml: z.boolean(),
  /** PA-341 rework: True when a restored/purged item is awaiting `raw_html` refill on next sync/push. */
  needsRefetch: z.boolean().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type VaultImportItem = z.infer<typeof VaultImportItem>;

export const VaultImportCursor = z.object({
  vaultId: z.string(),
  sourceId: z.string(),
  backfillNextUrl: z.string().nullable(),
  backfillCompleted: z.boolean(),
  /** PA-341 rework: Resume URL persisted when incremental sync stops before hitting known items. */
  incrementalNextUrl: z.string().nullable().optional(),
  /** PA-341 rework: True while an incremental sync run is mid-catchup and will resume from `incrementalNextUrl`. */
  incrementalPending: z.boolean().optional(),
  lastSyncAt: z.number().int().nullable(),
  lastSyncMode: VaultImportSyncMode.nullable(),
  authRequired: z.boolean(),
  lastError: z.string().nullable(),
  adminUrl: z.string().nullable(),
});
export type VaultImportCursor = z.infer<typeof VaultImportCursor>;

export const SyncVaultImportsRequest = z.object({
  sourceId: z
    .string()
    .trim()
    .regex(
      VAULT_KNOWLEDGE_SOURCE_ID_RE,
      'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
    ),
  mode: VaultImportSyncMode.default('incremental'),
  maxPages: z.number().int().min(1).max(MAX_IMPORT_SYNC_PAGES).optional(),
  resetCursor: z.boolean().optional(),
});
export type SyncVaultImportsRequest = z.infer<typeof SyncVaultImportsRequest>;

export const SyncVaultImportsResponse = z.object({
  ok: z.boolean(),
  vaultId: z.string(),
  sourceId: z.string(),
  mode: VaultImportSyncMode,
  pagesFetched: z.number().int().nonnegative(),
  itemsSeen: z.number().int().nonnegative(),
  insertedCount: z.number().int().nonnegative(),
  /** PA-341 rework: Count of existing pending/approved rows whose missing `raw_html` was refilled. */
  refilledCount: z.number().int().nonnegative().optional(),
  autoSkippedCount: z.number().int().nonnegative(),
  dedupedCount: z.number().int().nonnegative(),
  stoppedEarly: z.boolean(),
  backfillCompleted: z.boolean(),
  nextUrl: z.string().nullable(),
  authRequired: z.boolean(),
  adminUrl: z.string().nullable(),
  error: z.string().nullable(),
  cursor: VaultImportCursor,
});
export type SyncVaultImportsResponse = z.infer<typeof SyncVaultImportsResponse>;

export const PushVaultImportsFeedPayload = z
  .object({
    version: z.string().optional(),
    title: z.string().optional(),
    home_page_url: z.string().optional(),
    next_url: z.string().optional(),
    items: z
      .array(z.record(z.string(), z.unknown()))
      .max(
        MAX_IMPORT_PUSH_ITEMS,
        `Push batch exceeds maximum of ${MAX_IMPORT_PUSH_ITEMS} items per request.`,
      ),
  })
  .passthrough();
export type PushVaultImportsFeedPayload = z.infer<typeof PushVaultImportsFeedPayload>;

export const PushVaultImportsRequest = z
  .object({
    sourceId: z
      .string()
      .trim()
      .regex(
        VAULT_KNOWLEDGE_SOURCE_ID_RE,
        'Source id must be 1-120 characters of letters, digits, ".", "_", or "-" starting with a letter or digit.',
      )
      .optional(),
    sourceName: z.string().trim().min(1).max(160).optional(),
    feed: PushVaultImportsFeedPayload.optional(),
    version: z.string().optional(),
    title: z.string().optional(),
    home_page_url: z.string().optional(),
    next_url: z.string().optional(),
    items: z
      .array(z.record(z.string(), z.unknown()))
      .max(
        MAX_IMPORT_PUSH_ITEMS,
        `Push batch exceeds maximum of ${MAX_IMPORT_PUSH_ITEMS} items per request.`,
      )
      .optional(),
  })
  .passthrough()
  .superRefine((data, ctx) => {
    if (!data.feed && !Array.isArray(data.items)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Request must provide a JSON Feed 1.1 object in "feed" or a top-level "items" array.',
        path: ['items'],
      });
    }
  });
export type PushVaultImportsRequest = z.infer<typeof PushVaultImportsRequest>;

export const PushVaultImportsResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  sourceId: z.string(),
  receivedCount: z.number().int().nonnegative(),
  insertedCount: z.number().int().nonnegative(),
  /** PA-341 rework: Count of existing pending/approved rows whose missing `raw_html` was refilled. */
  refilledCount: z.number().int().nonnegative().optional(),
  autoSkippedCount: z.number().int().nonnegative(),
  dedupedCount: z.number().int().nonnegative(),
  invalidCount: z.number().int().nonnegative(),
});
export type PushVaultImportsResponse = z.infer<typeof PushVaultImportsResponse>;

export const ListVaultImportsStatusFilter = z.enum([
  'all',
  'pending',
  'approved',
  'imported',
  'skipped',
  'deleted_upstream',
]);
export type ListVaultImportsStatusFilter = z.infer<typeof ListVaultImportsStatusFilter>;

export const ListVaultImportsQuery = z.object({
  status: ListVaultImportsStatusFilter.optional(),
  sourceId: z.string().trim().min(1).max(120).optional(),
  collection: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  itemType: z.string().trim().min(1).max(64).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_IMPORT_LIST_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});
export type ListVaultImportsQuery = z.infer<typeof ListVaultImportsQuery>;

export const VaultImportStatusCounts = z.object({
  pending: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  imported: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  deleted_upstream: z.number().int().nonnegative(),
});
export type VaultImportStatusCounts = z.infer<typeof VaultImportStatusCounts>;

export const ListVaultImportsResponse = z.object({
  vaultId: z.string(),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  items: z.array(VaultImportItem),
  byStatus: VaultImportStatusCounts,
  byCollection: z.record(z.string(), z.number().int().nonnegative()),
  byCategory: z.record(z.string(), z.number().int().nonnegative()),
  cursors: z.array(VaultImportCursor),
});
export type ListVaultImportsResponse = z.infer<typeof ListVaultImportsResponse>;

export const BatchUpdateImportStatus = z.enum(['pending', 'approved', 'skipped']);
export type BatchUpdateImportStatus = z.infer<typeof BatchUpdateImportStatus>;

export const BatchImportRefusalReason = z.enum([
  'not_found',
  'already_imported',
  'deleted_upstream',
  'content_purged',
]);
export type BatchImportRefusalReason = z.infer<typeof BatchImportRefusalReason>;

export const BatchUpdateVaultImportRefusal = z.object({
  id: z.string(),
  reason: BatchImportRefusalReason,
  message: z.string(),
});
export type BatchUpdateVaultImportRefusal = z.infer<typeof BatchUpdateVaultImportRefusal>;

export const VaultImportSelectionFilter = z.object({
  status: VaultImportItemStatus.optional(),
  sourceId: z.string().trim().min(1).max(120).optional(),
  collection: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  itemType: z.string().trim().min(1).max(64).optional(),
  q: z.string().trim().min(1).max(200).optional(),
});
export type VaultImportSelectionFilter = z.infer<typeof VaultImportSelectionFilter>;

export const BatchUpdateVaultImportsRequest = z
  .object({
    ids: z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_IMPORT_BATCH_IDS).optional(),
    filter: VaultImportSelectionFilter.optional(),
    status: BatchUpdateImportStatus.optional(),
    chosenCategory: z.string().trim().min(1).max(80).nullable().optional(),
    /**
     * PA-341 rework: Explicit restore flag moving purged `skipped` rows back to
     * `pending` with `needs_refetch = true` so the next sync/push refills `raw_html`.
     */
    restore: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasIds = Array.isArray(data.ids) && data.ids.length > 0;
    const hasFilter = data.filter !== undefined;
    if (!hasIds && !hasFilter) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must specify either "ids" or "filter" to select items.',
        path: ['ids'],
      });
    }
    if (hasIds && hasFilter) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Specify either "ids" or "filter", not both.',
        path: ['filter'],
      });
    }
    if (
      data.status === undefined &&
      data.chosenCategory === undefined &&
      data.restore !== true
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must specify at least one of "status", "chosenCategory", or "restore".',
        path: ['status'],
      });
    }
    if (data.restore === true && data.status !== undefined && data.status !== 'pending') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"restore: true" can only transition items to "pending".',
        path: ['status'],
      });
    }
    if (data.chosenCategory === 'skip' && data.status === 'approved') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set status to "approved" when chosenCategory is "skip".',
        path: ['status'],
      });
    }
  });
export type BatchUpdateVaultImportsRequest = z.infer<typeof BatchUpdateVaultImportsRequest>;

export const BatchUpdateVaultImportsResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  updatedCount: z.number().int().nonnegative(),
  /** PA-341 rework: Per-item IDs successfully updated in this batch call. */
  updated: z.array(z.string()).optional(),
  /** PA-341 rework: Per-item refusals (e.g. `deleted_upstream`, `content_purged`, `already_imported`). */
  refused: z.array(BatchUpdateVaultImportRefusal).optional(),
});
export type BatchUpdateVaultImportsResponse = z.infer<typeof BatchUpdateVaultImportsResponse>;

export const ClassifyVaultImportsRequest = z.object({
  ids: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .max(MAX_IMPORT_CLASSIFY_ITEMS_PER_REQUEST)
    .optional(),
  sourceId: z.string().trim().min(1).max(120).optional(),
  collection: z.string().trim().min(1).max(200).optional(),
  onlyUnclassified: z.boolean().default(true),
  maxItems: z
    .number()
    .int()
    .min(1)
    .max(MAX_IMPORT_CLASSIFY_ITEMS_PER_REQUEST)
    .default(DEFAULT_IMPORT_CLASSIFY_MAX_ITEMS),
  batchSize: z
    .number()
    .int()
    .min(1)
    .max(MAX_IMPORT_CLASSIFY_BATCH_SIZE)
    .default(DEFAULT_IMPORT_CLASSIFY_BATCH_SIZE),
  modelId: z.string().trim().min(1).max(160).optional(),
});
export type ClassifyVaultImportsRequest = z.infer<typeof ClassifyVaultImportsRequest>;

export const ClassifyVaultImportsResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  model: z.string().nullable(),
  batchesRun: z.number().int().nonnegative(),
  attemptedCount: z.number().int().nonnegative(),
  classifiedCount: z.number().int().nonnegative(),
  fallbackCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  errors: z.array(z.string()),
});
export type ClassifyVaultImportsResponse = z.infer<typeof ClassifyVaultImportsResponse>;

/**
 * PA-342 (Knowledge Import, Phase 3): Background batch vault materializer DTOs
 * for `POST /api/notes/vaults/:id/imports/materialize` and
 * `GET /api/notes/vaults/:id/imports/jobs/:jobId`.
 */
export const DEFAULT_IMPORT_MATERIALIZE_BATCH_SIZE = 50;
export const MAX_IMPORT_MATERIALIZE_BATCH_SIZE = 200;
export const MAX_IMPORT_MATERIALIZE_ITEM_IDS = 500;

export const VaultImportJobStatus = z.enum(['running', 'completed', 'failed']);
export type VaultImportJobStatus = z.infer<typeof VaultImportJobStatus>;

export const VaultImportJobError = z.object({
  itemId: z.string(),
  message: z.string(),
});
export type VaultImportJobError = z.infer<typeof VaultImportJobError>;

export const MaterializeVaultImportsRequest = z.object({
  itemIds: z
    .array(z.string().trim().min(1).max(64))
    .min(1)
    .max(MAX_IMPORT_MATERIALIZE_ITEM_IDS)
    .optional(),
  batchSize: z
    .number()
    .int()
    .min(1)
    .max(MAX_IMPORT_MATERIALIZE_BATCH_SIZE)
    .default(DEFAULT_IMPORT_MATERIALIZE_BATCH_SIZE),
});
export type MaterializeVaultImportsRequest = z.infer<typeof MaterializeVaultImportsRequest>;

export const MaterializeVaultImportsResponse = z.object({
  ok: z.literal(true),
  vaultId: z.string(),
  jobId: z.string(),
  total: z.number().int().nonnegative(),
  status: VaultImportJobStatus,
});
export type MaterializeVaultImportsResponse = z.infer<typeof MaterializeVaultImportsResponse>;

export const VaultImportJobSkippedItem = z.object({
  itemId: z.string(),
  reason: z.string(),
});
export type VaultImportJobSkippedItem = z.infer<typeof VaultImportJobSkippedItem>;

export const VaultImportJobProgressResponse = z.object({
  jobId: z.string(),
  vaultId: z.string(),
  status: VaultImportJobStatus,
  total: z.number().int().nonnegative(),
  processed: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** PA-342 rework: Items skipped mid-job because their triage status or category changed. */
  skipped: z.number().int().nonnegative().optional(),
  skippedItems: z.array(VaultImportJobSkippedItem).optional(),
  downloadedImages: z.number().int().nonnegative(),
  reusedImages: z.number().int().nonnegative(),
  missingImages: z.number().int().nonnegative(),
  landedPaths: z.array(z.string()),
  errors: z.array(VaultImportJobError),
  commitShas: z.array(z.string()),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});
export type VaultImportJobProgressResponse = z.infer<typeof VaultImportJobProgressResponse>;
