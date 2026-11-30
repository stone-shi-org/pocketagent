import { z } from 'zod';
import { GitStatus } from './session.js';
import { DocFileEntry, DocWorkspaceExtractionProgress, DocWorkspaceIndexMode, DocWorkspaceIndexStatus } from './planner.js';

/**
 * PA-188 (Notes 1): Obsidian-style Notes vaults.
 *
 * A vault is not a fourth workspace type — it is a registered project folder
 * (`WorkspaceRegistry`) paired with a document workspace (`doc_workspaces` with
 * `kind = 'notes'`). These schemas define the read-only `.obsidian/` config
 * view, vault lifecycle DTOs, and optimistic-concurrency note read/write DTOs.
 */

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
  autoApproveEdits: z.boolean(),
  inboxDir: z.string(),
  versionStoreAvailable: z.boolean(),
  /** Vaults edit in place by default; worktrees are opt-in for large reorganizations. */
  defaultWorktreeMode: z.literal('none'),
  isGitRepo: z.boolean(),
  gitBranch: z.string().nullable(),
  gitStatus: GitStatus.nullable(),
  obsidianConfig: ObsidianVaultConfig,
});
export type NoteVaultInfo = z.infer<typeof NoteVaultInfo>;

export const NoteVaultListResponse = z.object({
  vaults: z.array(NoteVaultInfo),
});
export type NoteVaultListResponse = z.infer<typeof NoteVaultListResponse>;

export const CreateNewVaultRequest = z.object({
  mode: z.literal('new'),
  name: z.string().trim().min(1).max(120),
  /** Parent directory (e.g. a chosen workspace root) under which the vault folder is created. */
  parentDir: z.string().trim().min(1).max(2048),
  /** Optional single folder segment; defaults to a sanitized slug of `name`. */
  folderName: z.string().trim().min(1).max(120).optional(),
});
export type CreateNewVaultRequest = z.infer<typeof CreateNewVaultRequest>;

export const CloneVaultRequest = z.object({
  mode: z.literal('clone'),
  /** Git remote URL (SSH or HTTPS); cloned using the server user's existing SSH key / credential helper. */
  remoteUrl: z.string().trim().min(1).max(2048),
  /** Parent directory (e.g. a chosen workspace root) under which the repository is cloned. */
  parentDir: z.string().trim().min(1).max(2048),
  /** Optional single folder segment; inferred from `remoteUrl` when omitted. */
  folderName: z.string().trim().min(1).max(120).optional(),
  /** Optional display label; defaults to `folderName`. */
  name: z.string().trim().min(1).max(120).optional(),
});
export type CloneVaultRequest = z.infer<typeof CloneVaultRequest>;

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
  inboxDir: z.string().trim().min(1).max(120).optional(),
});
export type UpdateVaultRequest = z.infer<typeof UpdateVaultRequest>;

export const NoteVaultTreeResponse = z.object({
  vault: NoteVaultInfo,
  entries: z.array(DocFileEntry),
  hasBrief: z.boolean(),
  progress: DocWorkspaceExtractionProgress,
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
