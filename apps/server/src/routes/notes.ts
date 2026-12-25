import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  BatchUpdateNoteAnnotationsRequest,
  BatchUpdateVaultImportsRequest,
  ClassifyVaultImportsRequest,
  ClipUrlRequest,
  ConvertInkToTextRequest,
  CreateDayPlannerBlockRequest,
  CreateInkNotebookRequest,
  CreateNoteAnnotationRequest,
  CreateNoteRequest,
  CreateVaultRequest,
  CreateVaultWorktreeRequest,
  DeleteNoteAnnotationRequest,
  DetectNotebookDatesRequest,
  DiscardVaultWorktreeRequest,
  FetchVaultFeedsRequest,
  LIMITS,
  ListVaultImportsQuery,
  MAX_ATTACHMENT_NAME_CHARS,
  MAX_IMPORT_PUSH_BODY_BYTES,
  MAX_INK_NOTEBOOK_PDF_BYTES,
  ManagePaperNotebookPagesRequest,
  ManagePdfNotebookPagesRequest,
  MarkVaultFeedsSeenRequest,
  MaterializeVaultImportsRequest,
  MergeVaultWorktreeRequest,
  NoteCaptureRequest,
  NoteCompletionRequest,
  NoteDictationCleanupRequest,
  NoteRenamePreviewRequest,
  NoteRenameRequest,
  NoteTranslateRequest,
  NotesSearchRequest,
  OpenPeriodicNoteRequest,
  PatchVaultConfigRequest,
  PushVaultImportsRequest,
  ResolveVaultSyncConflictsRequest,
  SaveInkNotebookPageRequest,
  SaveNoteRequest,
  ScaffoldKnowledgeVaultRequest,
  SetNoteFileIconRequest,
  SetNotePinRequest,
  SetNoteStarRequest,
  SetVaultFeedSourceSecretRequest,
  SyncVaultImportsRequest,
  TestVaultFeedRequest,
  ToggleNoteTaskRequest,
  ToggleNotebookFlagRequest,
  UndoVaultChangeRequest,
  UpdateDayPlannerBlockRequest,
  UpdateNoteAnnotationRequest,
  UpdateNoteMasteryRequest,
  UpdateNotebookDatesRequest,
  UpdateNoteTaskRequest,
  UpdateVaultRequest,
  UploadCustomIconRequest,
  VaultHealthQuery,
  VaultIconSvgBatchRequest,
  VaultLearningStatusQuery,
  buildTranslateMessages,
  normalizeVaultKnowledgeConfig,
  resolveEffectiveNoteAutocompleteMode,
  resolveEffectiveNoteDictationCleanupMode,
  stripVaultKnowledgeSourceRuntimeFields,
  type NoteCompletionResponse,
  type NoteDictationCleanupResponse,
  type NoteVaultListResponse,
  type RescanVaultResponse,
  type SetNotePinResponse,
  type SetNoteStarResponse,
  type TriggerVaultSyncResponse,
  type VaultFeedSourcesResponse,
} from '@pocketagent/protocol';
import { AttachmentError, tooLargeMessage } from '../attachments/index.js';
import {
  DocVersionConflictError,
  DocWorkspaceAlreadyExistsError,
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
} from '../doc-workspaces/index.js';
import { NoteRenamePartialRollbackError } from '../notes/link-index.js';
import { NotesIconError } from '../notes/icons.js';
import { NoteAnnotationsError } from '../notes/annotations.js';
import { InkNotebookError } from '../notes/ink-notebooks.js';
import { InkRecognitionError } from '../notes/ink-recognition.js';
import { VaultConfigError } from '../notes/vault-config.js';
import { KnowledgeScaffoldError } from '../notes/knowledge-scaffold.js';
import { ClipperError } from '../notes/clipper.js';
import { FeedSecretError, summarizeSourceSecretStatus } from '../notes/feed-secrets.js';
import { FeedScoutError } from '../notes/feed-scout.js';
import { ImportTriageError } from '../notes/import-triage.js';
import { ImportClassifierError } from '../notes/import-classifier.js';
import { ImportMaterializerError } from '../notes/import-materializer.js';
import { ImportMediaError } from '../notes/import-media.js';
import { NotesSyncError } from '../notes/sync.js';
import {
  hasPinnedNotesInVault,
  isItemPinned,
  normalizeNoteMarkPath,
  setNotePinned,
  setNoteStarred,
} from '../chats/pins.js';
import { NotesVaultError } from '../notes/vaults.js';
import { NotesWorktreeError } from '../notes/worktrees.js';
import { attachmentPrincipal, sendAttachmentError } from './attachments.js';
import { SVG_ICON_CSP } from '../security-headers.js';
import {
  readPlannerNoteAutocompleteMode,
  readPlannerNoteDictationCleanupMode,
} from '../planner/store.js';
import { runNoteDictationCleanup } from '../notes/dictation-cleanup.js';
import { auditConfigChange, refuseDisallowedPrincipal } from './shared.js';
import { openSseStream } from './sse.js';

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

/**
 * PA-281: Note annotation routes accept only browser cookie sessions and bound
 * Hub credentials (`pah_`). External `pam_` / `pan_` / `phm_` / `pax_` bearer
 * tokens are rejected with 401 by `app.ts`'s `onRequest` hook; this guard
 * additionally refuses in-process MCP principals and Page Watch principals
 * with 403.
 */
function refuseDisallowedAnnotationPrincipal(request: FastifyRequest, reply: FastifyReply): boolean {
  if (
    request.mcpPrincipal !== undefined ||
    request.pageWatchPrincipal !== undefined ||
    (!request.authSession && !request.hubPrincipal)
  ) {
    void reply.code(403).send({
      error: {
        code: 'forbidden',
        message: 'Note annotations are only reachable with a browser session or bound Hub credential.',
      },
    });
    return true;
  }
  return false;
}

function mapNotesError(reply: FastifyReply, err: unknown): FastifyReply | never {
  if (err instanceof AttachmentError) {
    return sendAttachmentError(reply, err);
  }
  if (err instanceof DocWorkspaceNotFoundError) {
    return reply.code(404).send({ error: { code: 'not_found', message: err.message } });
  }
  if (err instanceof DocWorkspaceAlreadyExistsError) {
    return reply.code(409).send({ error: { code: 'already_exists', message: err.message } });
  }
  if (err instanceof NoteRenamePartialRollbackError) {
    return reply.code(409).send({
      error: {
        code: err.code,
        message: err.message,
        ...err.detail,
      },
    });
  }
  if (err instanceof VaultConfigError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
    });
  }
  if (err instanceof KnowledgeScaffoldError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof ClipperError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof FeedScoutError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof FeedSecretError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof ImportTriageError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof ImportClassifierError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof ImportMaterializerError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
    });
  }
  if (err instanceof ImportMediaError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof NotesIconError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
      },
    });
  }
  if (err instanceof NoteAnnotationsError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
    });
  }
  if (err instanceof InkNotebookError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
    });
  }
  if (err instanceof InkRecognitionError) {
    return reply.code(err.statusCode).send({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ?? {}),
      },
    });
  }
  if (err instanceof DocVersionConflictError) {
    return reply.code(409).send({
      error: {
        code: 'version_conflict',
        message: err.message,
        ...(err.conflict ? { conflict: err.conflict } : {}),
      },
    });
  }
  if (err instanceof DocWorkspaceValidationError) {
    return reply.code(400).send({ error: { code: 'bad_request', message: err.message } });
  }
  if (err instanceof NotesVaultError) {
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'forbidden'
          ? 403
          : err.code === 'already_exists' || err.code === 'capture_id_conflict'
            ? 409
            : err.code === 'git_failed'
              ? 422
              : 400;
    return reply.code(status).send({ error: { code: err.code, message: err.message } });
  }
  if (err instanceof NotesSyncError) {
    if (err.code === 'lock_timeout') {
      return reply
        .header('retry-after', '2')
        .code(503)
        .send({
          error: { code: err.code, message: err.message, ...(err.details ?? {}) },
        });
    }
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'forbidden'
          ? 403
          : err.code === 'vault_busy' || err.code === 'conflict' || err.code === 'no_conflict'
            ? 409
            : err.code === 'git_failed'
              ? 422
              : 400;
    return reply.code(status).send({
      error: { code: err.code, message: err.message, ...(err.details ?? {}) },
    });
  }
  if (err instanceof NotesWorktreeError) {
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'already_exists' ||
            err.code === 'branch_exists' ||
            err.code === 'worktree_busy' ||
            err.code === 'worktree_dirty' ||
            err.code === 'vault_conflict' ||
            err.code === 'merge_conflict'
          ? 409
          : err.code === 'git_failed'
            ? 422
            : 400;
    return reply.code(status).send({
      error: { code: err.code, message: err.message, ...(err.details ?? {}) },
    });
  }
  throw err;
}

export const notesRoutes: FastifyPluginAsync = async (app) => {
  const activeStreams = new Set<ReturnType<typeof openSseStream>>();
  // `preClose`, not `onClose`: held-open SSE streams keep `http.Server.close()`
  // from resolving until ended — same pattern as `routes/push.ts`.
  app.addHook('preClose', async () => {
    for (const stream of activeStreams) {
      stream.end();
    }
    activeStreams.clear();
  });

  app.get('/api/notes/vaults', async (_request, reply) => {
    const vaults = await app.pocket.notesVaults.listVaults();
    const response: NoteVaultListResponse = { vaults };
    return noStore(reply).send(response);
  });

  /**
   * PA-192 (Notes 5): Cross-vault search across all Notes vaults by default or
   * a named subset (`vaults?: string[]`), with optional `path` and `tag` filters.
   * Strictly read-only.
   */
  app.post('/api/notes/search', async (request, reply) => {
    const parsed = NotesSearchRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesVaults.searchNotes(parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults', async (request, reply) => {
    const parsed = CreateVaultRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const vault =
        parsed.data.mode === 'new'
          ? await app.pocket.notesVaults.createNewVault(parsed.data, request.log)
          : await app.pocket.notesVaults.cloneVault(parsed.data, request.log);
      auditConfigChange(request, 'notes vault created', {
        vaultId: vault.id,
        name: vault.name,
        path: vault.path,
        mode: parsed.data.mode,
      });
      return noStore(reply).code(201).send(vault);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const vault = await app.pocket.notesVaults.getVault(id);
    if (!vault) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Notes vault not found.' } });
    }
    return noStore(reply).send(vault);
  });

  app.patch('/api/notes/vaults/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const rawBody = request.body;
    if (rawBody && typeof rawBody === 'object' && 'path' in rawBody) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: 'Cannot change the directory path of a notes vault; renaming changes the label only.',
        },
      });
    }
    const parsed = UpdateVaultRequest.safeParse(rawBody);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    const hasRawNoteContextLevel =
      rawBody !== null &&
      typeof rawBody === 'object' &&
      (rawBody as Record<string, unknown>).noteAutocompleteContextLevel !== undefined;
    if (
      (parsed.data.noteAutocompleteMode !== undefined ||
        parsed.data.noteDictationCleanupMode !== undefined ||
        hasRawNoteContextLevel) &&
      request.mcpPrincipal !== undefined
    ) {
      return reply.code(403).send({
        error: {
          code: 'forbidden',
          message:
            'An MCP client cannot change note autocomplete or dictation cleanup settings on this host.',
        },
      });
    }
    try {
      const vault = await app.pocket.notesVaults.updateVault(id, parsed.data, request.log);
      auditConfigChange(request, 'notes vault updated', {
        vaultId: vault.id,
        fields: Object.keys(parsed.data),
      });
      return noStore(reply).send(vault);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.delete('/api/notes/vaults/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (isItemPinned(app.pocket.db, 'vault', id)) {
      return reply.code(409).send({
        error: { code: 'vault_pinned', message: 'Unpin this vault before removing it.' },
      });
    }
    const existingWs = app.pocket.docWorkspaces.get(id);
    if (existingWs?.kind === 'notes' && hasPinnedNotesInVault(app.pocket.db, id, existingWs.path)) {
      return reply.code(409).send({
        error: { code: 'vault_has_pinned', message: 'Unpin notes in this vault before removing it.' },
      });
    }
    try {
      const removed = app.pocket.notesVaults.removeVault(id);
      auditConfigChange(request, 'notes vault removed', {
        vaultId: id,
        name: removed.name,
        path: removed.path,
      });
      return reply.code(204).send();
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/pin', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SetNotePinRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    const ws = app.pocket.docWorkspaces.get(id);
    if (!ws || ws.kind !== 'notes') {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Vault not found.' } });
    }
    let relPath = normalizeNoteMarkPath(parsed.data.path);
    if (!relPath) {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'Note path is required.' } });
    }
    if (parsed.data.pinned) {
      try {
        const resolved = app.pocket.docWorkspaces.resolveExistingPath(id, relPath);
        if (!resolved.relPath) {
          return reply.code(400).send({ error: { code: 'bad_request', message: 'Note path is required.' } });
        }
        if (fs.lstatSync(resolved.absPath).isDirectory()) {
          return reply.code(400).send({
            error: { code: 'bad_request', message: 'Only notes/files can be pinned, not folders.' },
          });
        }
        relPath = resolved.relPath;
      } catch (err) {
        return mapNotesError(reply, err);
      }
    }
    setNotePinned(app.pocket.db, id, relPath, parsed.data.pinned);
    app.pocket.docWorkspaces.publishWorkspaceEvent(id, {
      type: 'tree_changed',
      vaultId: id,
      changedAt: Date.now(),
    });
    const response: SetNotePinResponse = { ok: true, path: relPath, pinned: parsed.data.pinned };
    return noStore(reply).send(response);
  });

  app.post('/api/notes/vaults/:id/star', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SetNoteStarRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    const ws = app.pocket.docWorkspaces.get(id);
    if (!ws || ws.kind !== 'notes') {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Vault not found.' } });
    }
    let relPath = normalizeNoteMarkPath(parsed.data.path);
    if (!relPath) {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'Note path is required.' } });
    }
    if (parsed.data.starred) {
      try {
        const resolved = app.pocket.docWorkspaces.resolveExistingPath(id, relPath);
        if (!resolved.relPath) {
          return reply.code(400).send({ error: { code: 'bad_request', message: 'Note path is required.' } });
        }
        if (fs.lstatSync(resolved.absPath).isDirectory()) {
          return reply.code(400).send({
            error: { code: 'bad_request', message: 'Only notes/files can be starred, not folders.' },
          });
        }
        relPath = resolved.relPath;
      } catch (err) {
        return mapNotesError(reply, err);
      }
    }
    setNoteStarred(app.pocket.db, id, relPath, parsed.data.starred);
    app.pocket.docWorkspaces.publishWorkspaceEvent(id, {
      type: 'tree_changed',
      vaultId: id,
      changedAt: Date.now(),
    });
    const response: SetNoteStarResponse = { ok: true, path: relPath, starred: parsed.data.starred };
    return noStore(reply).send(response);
  });

  app.get('/api/notes/vaults/:id/tree', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const tree = await app.pocket.notesVaults.getVaultTree(id);
      return noStore(reply).send(tree);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-191 (Notes 4): Lists structured coding-agent sessions (cwd = vault or
   * its worktrees) and Pocket Agent chats attached to this vault's doc workspace.
   */
  app.get('/api/notes/vaults/:id/chats', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const chats = await app.pocket.notesVaults.listVaultChats(id);
      return noStore(reply).send(chats);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/note', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { path?: string };
    if (!query.path || !query.path.trim()) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    try {
      const doc = await app.pocket.notesVaults.readNote(id, query.path);
      return noStore(reply).send(doc);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // Notes up to 5 MiB (`MAX_EDITABLE_NOTE_BYTES`) can be opened and edited; raise
  // Fastify's JSON body limit to 12 MiB so even a ~5 MiB note dense with `\n` or
  // `\"` (which up to doubles in JSON string encoding) never fails with 413.
  const NOTE_WRITE_BODY_LIMIT = 12 * 1024 * 1024;

  app.post('/api/notes/vaults/:id/note', { bodyLimit: NOTE_WRITE_BODY_LIMIT }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CreateNoteRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const doc = await app.pocket.notesVaults.createNote(id, parsed.data.path, parsed.data.content);
      return noStore(reply).code(201).send(doc);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.put('/api/notes/vaults/:id/note', { bodyLimit: NOTE_WRITE_BODY_LIMIT }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SaveNoteRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesVaults.saveNote(
        id,
        parsed.data.path,
        parsed.data.content,
        parsed.data.baseVersion,
      );
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-195 (Notes 8): Phone quick capture into today's Obsidian daily note
   * (format/folder/template from `.obsidian/daily-notes.json`, appended under
   * a timestamp with `baseVersion` retry) or a new note in `inbox_dir`,
   * landing optional PA-136 staged attachments and triggering git sync.
   */
  app.post('/api/notes/vaults/:id/capture', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = NoteCaptureRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesVaults.captureNote(id, parsed.data, {
        attachmentStaging: app.pocket.attachmentStaging,
        principal: attachmentPrincipal(request),
      });
      return noStore(reply).code(result.created && !result.deduplicated ? 201 : 200).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-330 (Notes Knowledge Studio, Phase 4): SSRF-safe URL & arXiv paper
   * clipper landing clean, deduplicated Markdown with YAML frontmatter into
   * `raw/`. Restricted strictly to browser cookie sessions and bound Hub
   * credentials (`pah_`) — never reachable by `pam_`/`pan_`/`pax_`/`phm_`
   * tokens, in-process MCP principals, or `isAllowedProvisionRoute`.
   * Clipped page contents are never written to server logs.
   */
  app.post('/api/notes/vaults/:id/clip', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'URL clipping')) return reply;
    const { id } = request.params as { id: string };
    const parsed = ClipUrlRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesClipper.clipUrlToVault(id, parsed.data);
      return noStore(reply).code(result.deduplicated ? 200 : 201).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-331 (Notes Knowledge Studio, Phase 5): Deterministic SSRF-safe feed
   * scout over enabled sources configured in `.pocketagent-notes/vault.json`.
   * Restricted strictly to browser cookie sessions (+ CSRF) and bound Hub
   * credentials (`pah_`) — refused on `/mcp`, `pam_`/`pan_`/`pax_`/`phm_`,
   * in-process MCP principals, and `isAllowedProvisionRoute`.
   */
  app.post('/api/notes/vaults/:id/feeds/fetch', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed scouting')) return reply;
    const { id } = request.params as { id: string };
    const parsed = FetchVaultFeedsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesFeedScout.fetchVaultFeeds(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-331 (Notes Knowledge Studio, Phase 5): Preview up to 5 items from a
   * single candidate source configuration WITHOUT mutating `note_feed_seen`.
   */
  app.post('/api/notes/vaults/:id/feeds/test', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed testing')) return reply;
    const { id } = request.params as { id: string };
    const parsed = TestVaultFeedRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesFeedScout.testVaultFeed(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-332: Explicitly record previously scouted items in `note_feed_seen`
   * after the UI durably saves them to a digest note. Same auth boundary as
   * `/feeds/fetch` and `/feeds/test`.
   */
  app.post('/api/notes/vaults/:id/feeds/mark-seen', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed mark-seen')) return reply;
    const { id } = request.params as { id: string };
    const parsed = MarkVaultFeedsSeenRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = app.pocket.notesFeedScout.markVaultFeedsSeen(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-340 (Knowledge Import, Phase 1): Returns configured feed source metadata
   * with boolean `hasAuthToken` summary and encryption availability — never
   * revealing secret bytes. Strictly browser cookie session (+ CSRF) or bound
   * Hub `pah_` only (refused on `/mcp` and `isAllowedProvisionRoute`).
   */
  app.get('/api/notes/vaults/:id/feeds/sources', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed sources')) return reply;
    const { id } = request.params as { id: string };
    try {
      const cfg = app.pocket.notesVaultConfig.getConfig(id);
      const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);
      const secretMeta = app.pocket.notesFeedSecrets.listSecretMetadata(id);
      const body: VaultFeedSourcesResponse = {
        vaultId: id,
        encryptionAvailable: app.pocket.notesFeedSecrets.encryptionAvailable,
        sources: knowledge.sources.map((src) => {
          const clean = stripVaultKnowledgeSourceRuntimeFields(src);
          const status = summarizeSourceSecretStatus(secretMeta.get(clean.id), clean.urlOrQuery);
          return {
            ...clean,
            hasAuthToken: status.hasAuthToken,
            tokenOriginMismatch: status.tokenOriginMismatch,
          };
        }),
      };
      return noStore(reply).send(body);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-340 (Knowledge Import, Phase 1): Write-only per-source encrypted bearer
   * token set/rotate route. Never writes to `.pocketagent-notes/vault.json`,
   * never reveals or logs token values, and is restricted strictly to browser
   * cookie session (+ CSRF) or bound Hub `pah_` (refused on `/mcp` and
   * `isAllowedProvisionRoute`).
   */
  app.put('/api/notes/vaults/:id/feeds/sources/:sourceId/secret', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed source secrets')) return reply;
    const { id, sourceId } = request.params as { id: string; sourceId: string };
    const parsed = SetVaultFeedSourceSecretRequest.safeParse(request.body);
    if (!parsed.success) {
      // Never echo request body or bearer token in validation errors.
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid feed secret payload.',
        },
      });
    }
    try {
      const result = app.pocket.notesFeedSecrets.setSecret(id, sourceId, parsed.data.token);
      auditConfigChange(request, 'notes feed source secret updated', {
        vaultId: id,
        sourceId: result.sourceId,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-340 (Knowledge Import, Phase 1): Clears any stored encrypted bearer
   * token for `(vaultId, sourceId)`. Same auth boundary as PUT secret.
   */
  app.delete('/api/notes/vaults/:id/feeds/sources/:sourceId/secret', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault feed source secrets')) return reply;
    const { id, sourceId } = request.params as { id: string; sourceId: string };
    try {
      const result = app.pocket.notesFeedSecrets.deleteSecret(id, sourceId);
      auditConfigChange(request, 'notes feed source secret deleted', {
        vaultId: id,
        sourceId: result.sourceId,
        deleted: result.deleted,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-341 (Knowledge Import, Phase 2): Durable triage queue, sync, push & pre-classifier ----

  /**
   * PA-341: Incremental or resumable backfill sync from a configured full-content
   * feed source into SQLite `note_import_items` + `note_import_cursors`.
   * Restricted strictly to browser cookie session (+ CSRF) or bound Hub `pah_`
   * (refused on `/mcp` and `isAllowedProvisionRoute`). Never logs item text.
   */
  app.post('/api/notes/vaults/:id/imports/sync', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import sync')) return reply;
    const { id } = request.params as { id: string };
    const parsed = SyncVaultImportsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid import sync payload.',
        },
      });
    }
    try {
      const result = await app.pocket.notesImportTriage.syncSource(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-341: Generic normalized JSON Feed 1.1 batch ingest feeding the same
   * SQLite triage queue and dedup ledger as live sync (bounded payload & count).
   */
  app.post(
    '/api/notes/vaults/:id/imports/push',
    { bodyLimit: MAX_IMPORT_PUSH_BODY_BYTES },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Vault import push')) return reply;
      const { id } = request.params as { id: string };
      const parsed = PushVaultImportsRequest.safeParse(request.body ?? {});
      if (!parsed.success) {
        // Never echo pushed item titles, URLs, excerpts, or HTML in validation errors.
        return noStore(reply).code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid JSON Feed push payload.',
          },
        });
      }
      try {
        const result = app.pocket.notesImportTriage.pushJsonFeed(id, parsed.data);
        return noStore(reply).send(result);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    },
  );

  /**
   * PA-341: Paginated triage queue list with filters (`status`, `sourceId`,
   * `collection`, `category`, `itemType`, `q`) and vault-wide facets
   * (`byStatus`, `byCollection`, `byCategory`, `cursors`).
   */
  app.get('/api/notes/vaults/:id/imports', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import queue')) return reply;
    const { id } = request.params as { id: string };
    const parsed = ListVaultImportsQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid import query parameters.',
        },
      });
    }
    try {
      const result = app.pocket.notesImportTriage.listImports(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-341: Bulk update `status` (`pending` / `approved` / `skipped`) and/or
   * `chosenCategory` by explicit item IDs or filtered selection. Automatically
   * clears `raw_html` when items transition to `'skipped'`.
   */
  app.patch('/api/notes/vaults/:id/imports/batch', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import triage')) return reply;
    const { id } = request.params as { id: string };
    const parsed = BatchUpdateVaultImportsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid batch triage payload.',
        },
      });
    }
    try {
      const result = app.pocket.notesImportTriage.batchUpdateImports(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-341: Optional batched LLM pre-classifier over `pending` triage items
   * (`chosen_category IS NULL`). Uses nonce-fenced untrusted item metadata
   * (<= 400-char excerpt, hostnames only), never touches non-pending items or
   * vault files, and logs zero item text.
   */
  app.post('/api/notes/vaults/:id/imports/classify', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import classification')) return reply;
    const { id } = request.params as { id: string };
    const parsed = ClassifyVaultImportsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid classification request.',
        },
      });
    }

    const abortController = new AbortController();
    const onAborted = (): void => abortController.abort();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    request.raw.on('aborted', onAborted);
    reply.raw.on('close', onClose);

    try {
      const result = await app.pocket.notesImportClassifier.classifyPendingImports(
        id,
        parsed.data,
        { signal: abortController.signal },
      );
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  });

  // ---- PA-342 (Knowledge Import, Phase 3): Background batch vault materializer ----

  /**
   * PA-342: Starts an asynchronous background materialization job converting
   * `approved` triage items into Obsidian-compatible Markdown notes with
   * optional local image downloads and GitHub repo catalog updates.
   * Enforces strictly one active job per vault. Restricted strictly to browser
   * cookie session (+ CSRF) or bound Hub `pah_` (refused on `/mcp` and
   * `isAllowedProvisionRoute`).
   */
  app.post('/api/notes/vaults/:id/imports/materialize', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import materialization')) return reply;
    const { id } = request.params as { id: string };
    const parsed = MaterializeVaultImportsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid materialization request.',
        },
      });
    }
    try {
      const result = app.pocket.notesImportMaterializer.startMaterialize(id, parsed.data);
      return noStore(reply).code(result.status === 'running' ? 202 : 200).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-342: Returns live progress for a vault materialization job (`status`,
   * `processed`, `succeeded`, `failed`, `downloadedImages`, `reusedImages`,
   * `missingImages`, `landedPaths`, `errors`, `commitShas`).
   */
  app.get('/api/notes/vaults/:id/imports/jobs/:jobId', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault import materialization job')) return reply;
    const { id, jobId } = request.params as { id: string; jobId: string };
    try {
      const result = app.pocket.notesImportMaterializer.getJobProgress(id, jobId);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-206 (Notes v2 4): Discovers Obsidian Kanban boards (`kanban-plugin`
   * frontmatter) and their lane summaries in a vault for the Quick Task picker.
   */
  app.get('/api/notes/vaults/:id/kanban/boards', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await app.pocket.notesVaults.listKanbanBoards(id);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  /**
   * PA-189 (Notes 2): Vault-scoped SSE stream delivering `file_changed`,
   * `file_deleted`, `file_renamed`, `tree_changed`, `watcher_status`, and
   * `vault_resync` events to connected browsers.
   */
  app.get('/api/notes/vaults/:id/events', async (request, reply) => {
    const { id } = request.params as { id: string };
    let watcherStatus;
    try {
      watcherStatus = app.pocket.notesVaults.getWatcherStatus(id);
    } catch (err) {
      return mapNotesError(reply, err);
    }

    let unsubscribe = (): void => {};
    const stream = openSseStream(request, reply, {
      heartbeatMs: 15_000,
      onClose: () => {
        activeStreams.delete(stream);
        unsubscribe();
      },
    });
    activeStreams.add(stream);

    unsubscribe = app.pocket.notesVaults.subscribeVaultEvents(id, (event) => {
      stream.write(event);
    });

    const syncStatus = app.pocket.notesSync.getSyncStatusSnapshot(id);
    stream.write({
      type: 'connected',
      vaultId: id,
      watcherStatus,
      syncStatus,
    });
  });

  /**
   * PA-189 (Notes 2): Forces an immediate vault rescan and attempts to re-arm
   * live watching if the watcher previously degraded to polling.
   */
  app.post('/api/notes/vaults/:id/rescan', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const watcherStatus = await app.pocket.notesVaults.rescanVault(id);
      const response: RescanVaultResponse = { ok: true, watcherStatus };
      return noStore(reply).send(response);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/index/retry', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const vault = await app.pocket.notesVaults.retryVaultIndexing(id);
      return noStore(reply).send(vault);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-190 (Notes 3): Git sync & conflicts -------------------------------

  app.get('/api/notes/vaults/:id/sync', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const status = await app.pocket.notesSync.getSyncStatus(id, true);
      return noStore(reply).send(status);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/sync', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const syncStatus = await app.pocket.notesSync.syncVault(id, 'manual');
      const response: TriggerVaultSyncResponse = { ok: true, syncStatus };
      return noStore(reply).send(response);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/sync/conflicts', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const conflicts = await app.pocket.notesSync.getConflicts(id);
      return noStore(reply).send(conflicts);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/sync/conflicts/resolve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ResolveVaultSyncConflictsRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const syncStatus = await app.pocket.notesSync.resolveConflicts(id, parsed.data);
      auditConfigChange(request, 'notes vault sync conflict resolved', {
        vaultId: id,
        files: parsed.data.resolutions.map((r) => ({ path: r.path, choice: r.choice })),
        resumeSync: parsed.data.resumeSync !== false,
      });
      const response: TriggerVaultSyncResponse = { ok: true, syncStatus };
      return noStore(reply).send(response);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-190 (Notes 3): Opt-in vault worktrees & merge ---------------------

  app.get('/api/notes/vaults/:id/worktrees', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const res = await app.pocket.notesWorktrees.listWorktrees(id);
      return noStore(reply).send(res);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/worktrees', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CreateVaultWorktreeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const worktree = await app.pocket.notesWorktrees.createWorktree(id, parsed.data.branchName);
      auditConfigChange(request, 'notes vault worktree created', {
        vaultId: id,
        branch: worktree.branch,
        cwd: worktree.cwd,
      });
      return noStore(reply).code(201).send(worktree);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/worktrees/diff', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { branch?: string };
    if (!query.branch || !query.branch.trim()) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required branch query parameter.' },
      });
    }
    try {
      const diff = await app.pocket.notesWorktrees.diffWorktree(id, query.branch);
      return noStore(reply).send(diff);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/worktrees/merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = MergeVaultWorktreeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesWorktrees.mergeWorktree(id, parsed.data);
      auditConfigChange(request, 'notes vault worktree merged', {
        vaultId: id,
        branch: result.mergedBranch,
        mainBranch: result.mainBranch,
        worktreeRemoved: result.worktreeRemoved,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/worktrees/discard', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = DiscardVaultWorktreeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      await app.pocket.notesWorktrees.discardWorktree(id, parsed.data.branch);
      auditConfigChange(request, 'notes vault worktree discarded', {
        vaultId: id,
        branch: parsed.data.branch,
      });
      return reply.code(204).send();
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-193 (Notes 6): Link index, backlinks, tags, quick switcher, rename ----

  app.get('/api/notes/vaults/:id/backlinks', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { path?: string; includeUnlinked?: string; limit?: string };
    if (!query.path || !query.path.trim()) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    const includeUnlinked = query.includeUnlinked !== 'false' && query.includeUnlinked !== '0';
    const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined;
    try {
      const result = app.pocket.notesLinks.getBacklinks(id, query.path, {
        includeUnlinked,
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/links', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { path?: string; limit?: string };
    if (!query.path || !query.path.trim()) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined;
    try {
      const result = app.pocket.notesLinks.getLocalLinks(id, query.path, {
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/tags', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { tag?: string };
    try {
      const result = app.pocket.notesLinks.getTags(id, query.tag);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/index/notes', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = app.pocket.notesLinks.listIndexNotes(id);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-203 (Notes v2 Foundation): vault.json config & task index --------

  app.get('/api/notes/vaults/:id/config', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault config')) return reply;
    const { id } = request.params as { id: string };
    try {
      const result = app.pocket.notesVaultConfig.getConfig(id);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.patch('/api/notes/vaults/:id/config', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Vault config')) return reply;
    const { id } = request.params as { id: string };
    const parsed = PatchVaultConfigRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesVaultConfig.patchConfig(id, parsed.data);
      auditConfigChange(request, 'notes vault config patched', {
        vaultId: id,
        sections: Object.keys(parsed.data.patch),
        version: result.version,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-327 (Notes Knowledge Studio, Phase 1): Idempotent vault scaffold ----

  app.post('/api/notes/vaults/:id/knowledge/scaffold', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Knowledge Studio scaffold')) return reply;
    const { id } = request.params as { id: string };
    const parsed = ScaffoldKnowledgeVaultRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesKnowledgeScaffold.scaffoldVault(id, parsed.data);
      auditConfigChange(request, 'notes knowledge studio scaffolded', {
        vaultId: id,
        preset: result.preset,
        createdCount: result.createdPaths.length,
        skippedCount: result.skippedPaths.length,
        configUpdated: result.configUpdated,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-329 (Notes Knowledge Studio, Phase 3): Derived vault health & learning ----

  app.get('/api/notes/vaults/:id/health', async (request, reply) => {
    const { id } = request.params as { id: string };
    const q = (request.query ?? {}) as { prefix?: unknown; staleDays?: unknown; limit?: unknown };
    const rawInput: Record<string, unknown> = {};
    if (typeof q.prefix === 'string' && q.prefix.trim().length > 0) {
      rawInput.prefix = q.prefix;
    }
    if (q.staleDays !== undefined && q.staleDays !== '') {
      const n = Number(q.staleDays);
      if (!Number.isFinite(n)) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'staleDays must be a valid integer.' },
        });
      }
      rawInput.staleDays = n;
    }
    if (q.limit !== undefined && q.limit !== '') {
      const n = Number(q.limit);
      if (!Number.isFinite(n)) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'limit must be a valid integer.' },
        });
      }
      rawInput.limit = n;
    }
    const parsed = VaultHealthQuery.safeParse(rawInput);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid query parameters.' },
      });
    }
    try {
      const result = app.pocket.notesLinks.getVaultHealth(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/learning/status', async (request, reply) => {
    const { id } = request.params as { id: string };
    const q = (request.query ?? {}) as { path?: unknown; asOf?: unknown };
    const rawInput: Record<string, unknown> = {};
    if (typeof q.path === 'string' && q.path.trim().length > 0) {
      rawInput.path = q.path;
    }
    if (typeof q.asOf === 'string' && q.asOf.trim().length > 0) {
      rawInput.asOf = q.asOf.trim();
    }
    const parsed = VaultLearningStatusQuery.safeParse(rawInput);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid query parameters.' },
      });
    }
    try {
      const result = app.pocket.notesLinks.getLearningStatus(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.patch('/api/notes/vaults/:id/learning/mastery', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Learning mastery update')) return reply;
    const { id } = request.params as { id: string };
    const parsed = UpdateNoteMasteryRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesVaults.updateNoteMastery(id, parsed.data);
      auditConfigChange(request, 'note learning mastery updated', {
        vaultId: id,
        path: result.path,
        mastery: result.mastery,
        unchanged: result.unchanged ?? false,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-205 (Notes v2 3): Iconize-compatible folder & file icons ---------

  app.get('/api/notes/vaults/:id/icons', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = app.pocket.notesIcons.getVaultIcons(id);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/icons/catalog', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { q?: string; pack?: string; limit?: string };
    const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined;
    try {
      const result = app.pocket.notesIcons.searchCatalog(id, {
        query: typeof query.q === 'string' ? query.q : '',
        pack: typeof query.pack === 'string' ? query.pack : '',
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/icons/svg/:iconId', async (request, reply) => {
    const { id, iconId } = request.params as { id: string; iconId: string };
    try {
      const loaded = app.pocket.notesIcons.getSanitizedSvg(id, iconId);
      if (!loaded) {
        return reply.code(404).send({
          error: { code: 'not_found', message: `Icon "${iconId}" not found.` },
        });
      }
      return reply
        .header('Content-Type', 'image/svg+xml; charset=utf-8')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', SVG_ICON_CSP)
        .header('Cache-Control', 'private, max-age=300')
        .send(loaded.svg);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/icons/svg-batch', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = VaultIconSvgBatchRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = app.pocket.notesIcons.getSvgBatch(id, parsed.data.iconIds);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/icons/custom', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UploadCustomIconRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesIcons.uploadCustomIcon(id, parsed.data);
      auditConfigChange(request, 'notes custom icon uploaded', {
        vaultId: id,
        iconId: result.iconId,
        sizeBytes: result.sizeBytes,
      });
      return noStore(reply).code(201).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.delete('/api/notes/vaults/:id/icons/custom/:name', async (request, reply) => {
    const { id, name } = request.params as { id: string; name: string };
    try {
      await app.pocket.notesIcons.deleteCustomIcon(id, name);
      auditConfigChange(request, 'notes custom icon deleted', {
        vaultId: id,
        name,
      });
      return reply.code(204).send();
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.put('/api/notes/vaults/:id/icons/file', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SetNoteFileIconRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesIcons.setFileIcon(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/tasks', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { query?: string; limit?: string };
    const rawQuery = typeof query.query === 'string' ? query.query : '';
    const parsedLimit = query.limit !== undefined ? Number(query.limit) : undefined;
    try {
      const result = app.pocket.notesTasks.queryTasks(id, rawQuery, {
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit >= 1
          ? { defaultLimit: Math.floor(parsedLimit) }
          : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/tasks/toggle', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ToggleNoteTaskRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesTasks.toggleTask(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/tasks/update', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UpdateNoteTaskRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesTasks.updateTask(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-207 (Notes v2 5): Calendar & Day Planner timeline ----------------

  app.get('/api/notes/vaults/:id/calendar', async (request, reply) => {
    const { id } = request.params as { id: string };
    const q = request.query as {
      from?: string;
      to?: string;
      includeBlocks?: string;
      includeTasks?: string;
      timeZone?: string;
      timezoneOffsetMinutes?: string;
    };
    if (!q.from || !q.to) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: 'Query parameters "from" and "to" (YYYY-MM-DD) are required.',
        },
      });
    }
    const parsedOffset =
      q.timezoneOffsetMinutes !== undefined ? Number(q.timezoneOffsetMinutes) : undefined;
    try {
      const result = await app.pocket.notesCalendar.getCalendarRange(id, {
        from: q.from.trim(),
        to: q.to.trim(),
        includeBlocks: q.includeBlocks === 'true' || q.includeBlocks === '1',
        includeTasks: q.includeTasks !== 'false' && q.includeTasks !== '0',
        ...(q.timeZone && q.timeZone.trim() ? { timeZone: q.timeZone.trim() } : {}),
        ...(parsedOffset !== undefined && Number.isFinite(parsedOffset)
          ? { timezoneOffsetMinutes: Math.trunc(parsedOffset) }
          : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/calendar/periodic-note', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = OpenPeriodicNoteRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesCalendar.openOrCreatePeriodicNote(id, parsed.data);
      return noStore(reply).code(result.created ? 201 : 200).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/calendar/blocks', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CreateDayPlannerBlockRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesCalendar.createDayPlannerBlock(id, parsed.data);
      return noStore(reply).code(201).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.patch('/api/notes/vaults/:id/calendar/blocks', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UpdateDayPlannerBlockRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesCalendar.updateDayPlannerBlock(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/rename/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = NoteRenamePreviewRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const preview = app.pocket.notesLinks.previewRename(id, parsed.data.fromPath, parsed.data.toPath);
      return noStore(reply).send(preview);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/rename', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = NoteRenameRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesLinks.executeRename(
        id,
        parsed.data.fromPath,
        parsed.data.toPath,
        {
          updateLinks: parsed.data.updateLinks,
        },
      );
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/changes/:changeId/undo', async (request, reply) => {
    const { id, changeId } = request.params as { id: string; changeId: string };
    const parsed = UndoVaultChangeRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const result = await app.pocket.notesLinks.undoChange(id, changeId, {
        confirmConflicts: parsed.data.confirmConflicts,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-281 (Notes Annotations 1/5): Sidecar CRUD & vault index listing ----
  app.get('/api/notes/vaults/:id/annotations', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const query = request.query as { path?: unknown; all?: unknown; kind?: unknown; limit?: unknown };
    try {
      const isAll = query.all === '1' || query.all === 'true' || query.all === true;
      if (isAll) {
        const kind = typeof query.kind === 'string' && query.kind.trim() ? query.kind.trim() : undefined;
        let limit: number | undefined;
        if (query.limit !== undefined && query.limit !== '') {
          const parsedLimit = Number(query.limit);
          if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
            return reply.code(400).send({
              error: { code: 'bad_request', message: 'limit must be a positive integer.' },
            });
          }
          limit = parsedLimit;
        }
        const res = app.pocket.noteAnnotations.listAll(id, { kind, limit });
        return noStore(reply).send(res);
      }

      const rawPath = typeof query.path === 'string' ? query.path.trim() : '';
      if (!rawPath) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Missing required path query parameter (or pass all=1).' },
        });
      }
      const res = app.pocket.noteAnnotations.listForNote(id, rawPath);
      return noStore(reply).send(res);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post(
    '/api/notes/vaults/:id/annotations',
    { bodyLimit: 2_500_000 },
    async (request, reply) => {
      if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
      const { id } = request.params as { id: string };
      const parsed = CreateNoteAnnotationRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
        });
      }
      try {
        const res = await app.pocket.noteAnnotations.create(id, parsed.data);
        return noStore(reply).code(201).send(res);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    },
  );

  app.patch(
    '/api/notes/vaults/:id/annotations',
    { bodyLimit: 2_500_000 },
    async (request, reply) => {
      if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
      const { id } = request.params as { id: string };
      const parsed = BatchUpdateNoteAnnotationsRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
        });
      }
      try {
        const res = await app.pocket.noteAnnotations.batchUpdate(id, parsed.data);
        return noStore(reply).send(res);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    },
  );

  app.patch(
    '/api/notes/vaults/:id/annotations/:annId',
    { bodyLimit: 2_500_000 },
    async (request, reply) => {
      if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
      const { id, annId } = request.params as { id: string; annId: string };
      const parsed = UpdateNoteAnnotationRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
        });
      }
      try {
        const res = await app.pocket.noteAnnotations.update(id, annId, parsed.data);
        return noStore(reply).send(res);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    },
  );

  app.delete('/api/notes/vaults/:id/annotations/:annId', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id, annId } = request.params as { id: string; annId: string };
    const query = (request.query ?? {}) as { path?: unknown; baseVersion?: unknown };
    const bodyObj =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as { path?: unknown; baseVersion?: unknown })
        : {};
    const parsed = DeleteNoteAnnotationRequest.safeParse({
      path: bodyObj.path ?? query.path,
      baseVersion: bodyObj.baseVersion ?? query.baseVersion,
    });
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid delete parameters.' },
      });
    }
    try {
      const res = await app.pocket.noteAnnotations.remove(id, annId, parsed.data);
      return noStore(reply).send(res);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-311 (Notes inline autocomplete, Phase 2): Opt-in model continuation ----
  app.post('/api/notes/vaults/:id/complete', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Note completion')) return reply;
    const { id } = request.params as { id: string };
    const ws = app.pocket.docWorkspaces.getLight(id);
    if (!ws || ws.kind !== 'notes') {
      return noStore(reply)
        .code(404)
        .send({ error: { code: 'not_found', message: 'Notes vault not found.' } });
    }

    const parsed = NoteCompletionRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      // Never echo request body or note text in validation errors.
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid completion request.',
        },
      });
    }

    let resolvedVault = ws;
    let resolvedRelPath = parsed.data.relPath;
    try {
      const resolved = app.pocket.notesVaults.resolveExistingNotePath(id, parsed.data.relPath);
      resolvedVault = resolved.workspace;
      resolvedRelPath = resolved.relPath;
    } catch (err) {
      return mapNotesError(reply, err);
    }

    const body = parsed.data;
    const isWarmup = body.warmup === true;
    const empty: NoteCompletionResponse = { completion: '', latencyMs: null, wireMode: null };

    const globalMode = readPlannerNoteAutocompleteMode(app.pocket.db);
    const effectiveMode = resolveEffectiveNoteAutocompleteMode(
      globalMode,
      resolvedVault.noteAutocompleteMode ?? 'inherit',
    );
    if (effectiveMode === 'off') {
      return noStore(reply).send(empty);
    }
    if (!isWarmup && body.prefix.trim().length === 0) {
      return noStore(reply).send(empty);
    }

    const abortController = new AbortController();
    const onAborted = (): void => abortController.abort();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    request.raw.on('aborted', onAborted);
    reply.raw.on('close', onClose);

    try {
      // PA-312: Intentionally ignore `body.contextLevel` — the server's
      // `noteAutocompleteContextLevel` setting is strictly authoritative so
      // clients can never escalate from `'basic'` to `'rich'`.
      const result = await app.pocket.noteAutocomplete.complete({
        vaultId: resolvedVault.id,
        relPath: resolvedRelPath,
        prefix: body.prefix,
        ...(body.suffix !== undefined ? { suffix: body.suffix } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.headings !== undefined ? { headings: body.headings } : {}),
        ...(body.device !== undefined ? { device: body.device } : {}),
        warmup: isWarmup,
        signal: abortController.signal,
      });
      return noStore(reply).send(result);
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  });

  // ---- PA-319 (Epic PA-315, Phase 3): Opt-in LLM cleanup for voice dictation ----
  app.post('/api/notes/vaults/:id/dictation/cleanup', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Note dictation cleanup')) return reply;
    const { id } = request.params as { id: string };
    const ws = app.pocket.docWorkspaces.get(id);
    if (!ws || ws.kind !== 'notes') {
      return noStore(reply)
        .code(404)
        .send({ error: { code: 'not_found', message: 'Notes vault not found.' } });
    }

    const parsed = NoteDictationCleanupRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      // Never echo dictated text or context in validation errors.
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid dictation cleanup request.',
        },
      });
    }

    const body = parsed.data;
    if (body.relPath !== undefined) {
      try {
        app.pocket.notesVaults.resolveExistingNotePath(id, body.relPath);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    }

    const globalMode = readPlannerNoteDictationCleanupMode(app.pocket.db);
    const vaultOverride = ws.noteDictationCleanupMode ?? 'inherit';
    const isManual = body.manual === true || body.mode === 'manual';

    // Vault-level 'off' is a strict privacy lockdown: refuse BOTH automatic and one-off manual calls.
    if (vaultOverride === 'off') {
      return noStore(reply).code(403).send({
        error: {
          code: 'dictation_cleanup_disabled',
          message: 'Dictation LLM cleanup is locked off for this vault in Vault Settings.',
        },
      });
    }

    // Global 'off' + vault 'inherit' refuses automatic calls; allow explicit one-off manual invocation only.
    const effectiveMode = resolveEffectiveNoteDictationCleanupMode(globalMode, vaultOverride);
    if (effectiveMode === 'off' && !isManual) {
      return noStore(reply).code(403).send({
        error: {
          code: 'dictation_cleanup_disabled',
          message:
            'Dictation LLM cleanup is turned off. Enable it in Settings or Vault Settings, or trigger manual Clean up.',
        },
      });
    }

    const target = app.pocket.plannerChats.resolveFastPromptTarget({
      requireChatCapability: true,
      retry: false,
    });
    if (!target) {
      return noStore(reply).code(503).send({
        error: {
          code: 'not_configured',
          message: 'No chat-capable AI model is configured in Settings → Providers & Models.',
        },
      });
    }

    const abortController = new AbortController();
    const onAborted = (): void => abortController.abort();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    request.raw.on('aborted', onAborted);
    reply.raw.on('close', onClose);

    try {
      const outcome = await runNoteDictationCleanup({
        plannerChats: app.pocket.plannerChats,
        target,
        text: body.text,
        ...(body.language !== undefined ? { language: body.language } : {}),
        ...(body.sttHasPunctuation !== undefined
          ? { sttHasPunctuation: body.sttHasPunctuation }
          : {}),
        ...(body.context !== undefined ? { context: body.context } : {}),
        signal: abortController.signal,
      });

      // Privacy invariant: NEVER log dictated text, context, or cleaned output (ids, lengths, latency, model only).
      request.log.info(
        {
          vaultId: id,
          mode: body.mode ?? (isManual ? 'manual' : effectiveMode),
          ...outcome.logMeta,
        },
        'note dictation cleanup completed',
      );
      return noStore(reply).send(outcome.response);
    } catch {
      if (abortController.signal.aborted) {
        const abortedResponse: NoteDictationCleanupResponse = {
          cleanedText: body.text,
          changed: false,
          skippedReason: 'aborted',
          model: target.label || target.modelId,
          latencyMs: null,
        };
        return noStore(reply).send(abortedResponse);
      }
      const contextLength =
        (body.context?.noteTitle?.length ?? 0) +
        (body.context?.activeHeading?.length ?? 0) +
        (body.context?.precedingText?.length ?? 0) +
        (body.context?.localTerms?.reduce((sum, t) => sum + t.length, 0) ?? 0);
      request.log.warn(
        {
          vaultId: id,
          inputLength: body.text.length,
          contextLength,
          modelId: target.modelId,
        },
        'note dictation cleanup failed',
      );
      const fallbackResponse: NoteDictationCleanupResponse = {
        cleanedText: body.text,
        changed: false,
        skippedReason: 'model_error',
        model: target.label || target.modelId,
        latencyMs: null,
      };
      return noStore(reply).send(fallbackResponse);
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  });

  // ---- PA-286 (Notes Annotations 6/6): Context-aware Fast AI selection translate ----
  app.post('/api/notes/vaults/:id/translate', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const vault = await app.pocket.notesVaults.getVault(id);
    if (!vault) {
      return noStore(reply)
        .code(404)
        .send({ error: { code: 'not_found', message: 'Notes vault not found.' } });
    }

    const parsed = NoteTranslateRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid translate request.',
        },
      });
    }

    const target = app.pocket.plannerChats.resolveFastPromptTarget({
      requireChatCapability: true,
      retry: false,
    });
    if (!target) {
      return noStore(reply).code(503).send({
        error: {
          code: 'not_configured',
          message: 'No chat-capable AI model is configured in Settings → Providers & Models.',
        },
      });
    }

    const nonce = crypto.randomBytes(12).toString('hex');
    const messages = buildTranslateMessages({
      text: parsed.data.text,
      targetLanguage: parsed.data.targetLanguage,
      context: parsed.data.context ?? null,
      nonce,
    });

    const abortController = new AbortController();
    const stream = openSseStream(request, reply, {
      onClose: () => {
        activeStreams.delete(stream);
        abortController.abort();
      },
    });
    activeStreams.add(stream);

    try {
      let sawDone = false;
      for await (const evt of app.pocket.plannerChats.streamFastPrompt({
        target,
        messages,
        signal: abortController.signal,
      })) {
        if (abortController.signal.aborted || stream.closed) break;
        if (evt.type === 'text_delta') {
          stream.write({ delta: evt.text });
        } else if (evt.type === 'done') {
          sawDone = true;
          stream.write({
            done: true,
            model: evt.label || evt.modelId,
            slot: evt.slot,
          });
        }
      }
      if (!sawDone && !abortController.signal.aborted && !stream.closed) {
        stream.write({
          done: true,
          model: target.label || target.modelId,
          slot: target.slot,
        });
      }
    } catch (err) {
      if (!abortController.signal.aborted && !stream.closed) {
        // Never log selection, context, or translation content (ids, lengths, model only).
        const contextChars =
          (parsed.data.context?.articleTitle?.length ?? 0) +
          (parsed.data.context?.sectionHeading?.length ?? 0) +
          (parsed.data.context?.surroundingText?.length ?? 0);
        request.log.warn(
          {
            vaultId: id,
            textLength: parsed.data.text.length,
            contextLength: contextChars,
            targetLanguage: parsed.data.targetLanguage,
            modelId: target.modelId,
          },
          'note selection translate failed',
        );
        const message = err instanceof Error ? err.message : 'Translation failed.';
        stream.write({ error: message });
      }
    } finally {
      activeStreams.delete(stream);
      stream.end();
    }
  });

  // ---- PA-296 / PA-300 (Epic PA-295): Ink notebooks (PDF, generated planner, blank/paper) ----
  app.post('/api/notes/vaults/:id/notebooks', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = CreateInkNotebookRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const body = parsed.data;
      const result =
        body.kind === 'planner'
          ? await app.pocket.notesInkNotebooks.createPlannerNotebook(id, body)
          : body.kind === 'paper'
            ? await app.pocket.notesInkNotebooks.createPaperNotebook(id, body)
            : await app.pocket.notesInkNotebooks.createNotebookFromExistingPdf(id, body);
      return noStore(reply).code(201).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-300: Paper notebook page management (add, duplicate, delete, reorder, set_template) ----
  app.post('/api/notes/vaults/:id/notebooks/manage-pages', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = ManagePaperNotebookPagesRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid manage-pages body.' },
      });
    }
    try {
      const result = await app.pocket.notesInkNotebooks.managePaperNotebookPages(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PDF-backed ink notebook view-only page hide / restore ----
  app.post('/api/notes/vaults/:id/notebooks/manage-pdf-pages', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = ManagePdfNotebookPagesRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid manage-pdf-pages body.' },
      });
    }
    try {
      const result = await app.pocket.notesInkNotebooks.managePdfNotebookPages(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- Ink notebook page bookmark / flag toggle ----
  app.post('/api/notes/vaults/:id/notebooks/flag-page', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = ToggleNotebookFlagRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid flag-page body.' },
      });
    }
    try {
      const result = await app.pocket.notesInkNotebooks.setPageFlagged(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/notebooks/pages', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const query = request.query as { path?: unknown };
    const rawPath = typeof query.path === 'string' ? query.path.trim() : '';
    if (!rawPath) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    try {
      const result = app.pocket.notesInkNotebooks.listWrittenPages(id, rawPath);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/notebooks/page', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const query = request.query as { path?: unknown; page?: unknown; pageKey?: unknown };
    const rawPath = typeof query.path === 'string' ? query.path.trim() : '';
    const pageKey = typeof query.pageKey === 'string' && query.pageKey.trim() ? query.pageKey.trim() : undefined;
    const pageNum = query.page !== undefined ? Number(query.page) : pageKey ? 1 : Number.NaN;
    if (!rawPath) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    if (!pageKey && (!Number.isInteger(pageNum) || pageNum < 1)) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Query parameter "page" must be a positive integer (or pass "pageKey").' },
      });
    }
    try {
      const result = await app.pocket.notesInkNotebooks.readPage(
        id,
        rawPath,
        Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : 1,
        pageKey,
      );
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // Ink page JSON is capped at 2 MiB (`MAX_INK_PAGE_BYTES`); allow 3 MiB JSON body headroom.
  const INK_PAGE_WRITE_BODY_LIMIT = 3 * 1024 * 1024;
  app.put(
    '/api/notes/vaults/:id/notebooks/page',
    { bodyLimit: INK_PAGE_WRITE_BODY_LIMIT },
    async (request, reply) => {
      if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
      const { id } = request.params as { id: string };
      const parsed = SaveInkNotebookPageRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid ink page body.' },
        });
      }
      try {
        const result = await app.pocket.notesInkNotebooks.savePage(id, parsed.data, 'user');
        return noStore(reply).send(result);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    },
  );

  // ---- PA-297 (Ink Notebooks 2): Planner dates, layout regions & daily cross-links ----

  app.post('/api/notes/vaults/:id/notebooks/detect-dates', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = DetectNotebookDatesRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid detect-dates body.' },
      });
    }
    try {
      const visionFallback = parsed.data.useVisionFallback
        ? async (samples: Array<{ page: number; textSnippet: string }>) => {
            const target = app.pocket.plannerChats.resolveFastPromptTarget({
              requireChatCapability: true,
              retry: false,
            });
            if (!target) return { entries: {}, modelUsed: null };
            const snippetLines = samples
              .map((s) => `Page ${s.page}: ${s.textSnippet.replace(/\s+/g, ' ').slice(0, 300)}`)
              .join('\n');
            let content = '';
            for await (const evt of app.pocket.plannerChats.streamFastPrompt({
              target,
              messages: [
                {
                  role: 'system',
                  content:
                    'Identify planner page dates from text snippets. Reply with ONLY JSON mapping page number string to {"kind":"day"|"week"|"month"|"year","date":"YYYY-MM-DD"|"YYYY-Www"|"YYYY-MM"|"YYYY"}.',
                },
                { role: 'user', content: `Detect page dates:\n${snippetLines}` },
              ],
              signal: AbortSignal.timeout(20_000),
            })) {
              if (evt.type === 'done') content = evt.content;
            }
            const clean = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
            const entries: Record<string, { kind: 'day' | 'week' | 'month' | 'year'; date?: string }> = {};
            try {
              const obj = JSON.parse(clean) as Record<string, { kind?: string; date?: string }>;
              for (const [k, v] of Object.entries(obj)) {
                if (
                  /^[1-9]\d*$/.test(k) &&
                  v &&
                  (v.kind === 'day' || v.kind === 'week' || v.kind === 'month' || v.kind === 'year')
                ) {
                  entries[k] = { kind: v.kind, ...(typeof v.date === 'string' ? { date: v.date } : {}) };
                }
              }
            } catch {
              // ignore malformed JSON
            }
            return { entries, modelUsed: target.label || target.modelId };
          }
        : undefined;

      const result = await app.pocket.notesInkNotebooks.detectNotebookDates(id, parsed.data, visionFallback);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.patch('/api/notes/vaults/:id/notebooks/dates', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = UpdateNotebookDatesRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid update-dates body.' },
      });
    }
    try {
      const result = await app.pocket.notesInkNotebooks.updateNotebookDates(id, parsed.data);
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/notebooks/layout', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const q = request.query as { path?: unknown; page?: unknown; pageKey?: unknown; date?: unknown; view?: unknown };
    const rawPath = typeof q.path === 'string' ? q.path.trim() : '';
    if (!rawPath) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    const pageNum = q.page !== undefined ? Number(q.page) : undefined;
    if (pageNum !== undefined && (!Number.isInteger(pageNum) || pageNum < 1)) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Query parameter "page" must be a positive integer.' },
      });
    }
    const pageKey = typeof q.pageKey === 'string' && q.pageKey.trim() ? q.pageKey.trim() : undefined;
    const dateStr = typeof q.date === 'string' && q.date.trim() ? q.date.trim() : undefined;
    const viewStr =
      q.view === 'day' || q.view === 'week' || q.view === 'month' || q.view === 'year' || q.view === 'other'
        ? q.view
        : undefined;
    try {
      const result = await app.pocket.notesInkNotebooks.getNotebookLayout(id, rawPath, {
        ...(pageNum !== undefined ? { page: pageNum } : {}),
        ...(pageKey ? { pageKey } : {}),
        ...(dateStr ? { date: dateStr } : {}),
        ...(viewStr ? { view: viewStr } : {}),
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/notebooks/daily-links', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const q = request.query as { date?: unknown; timeZone?: unknown; timezoneOffsetMinutes?: unknown };
    const dateStr = typeof q.date === 'string' && q.date.trim() ? q.date.trim() : undefined;
    const tz = typeof q.timeZone === 'string' && q.timeZone.trim() ? q.timeZone.trim() : undefined;
    const offset =
      q.timezoneOffsetMinutes !== undefined && Number.isFinite(Number(q.timezoneOffsetMinutes))
        ? Number(q.timezoneOffsetMinutes)
        : undefined;
    try {
      const result = await app.pocket.notesInkNotebooks.getDailyCrossLinks(id, dateStr, {
        timeZone: tz,
        timezoneOffsetMinutes: offset,
      });
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-298 (Ink Notebooks 3): Handwriting recognition & Convert to text ----

  app.get('/api/notes/vaults/:id/notebooks/recognition-status', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    try {
      const ws = app.pocket.docWorkspaces.get(id);
      if (!ws || ws.kind !== 'notes') {
        throw new DocWorkspaceNotFoundError(`Notes vault not found: ${id}`);
      }
      const status = app.pocket.notesInkRecognition.getVaultStatus(id);
      return noStore(reply).send(status);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.get('/api/notes/vaults/:id/notebooks/recognition', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const q = request.query as { path?: unknown; page?: unknown; pageKey?: unknown };
    const rawPath = typeof q.path === 'string' ? q.path.trim() : '';
    const pageKey = typeof q.pageKey === 'string' && q.pageKey.trim() ? q.pageKey.trim() : undefined;
    const pageNum = q.page !== undefined ? Number(q.page) : pageKey ? 1 : Number.NaN;
    if (!rawPath) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Missing required path query parameter.' },
      });
    }
    if (!pageKey && (!Number.isInteger(pageNum) || pageNum < 1)) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Query parameter "page" must be a positive integer.' },
      });
    }
    try {
      const resolved = app.pocket.docWorkspaces.resolveExistingPath(id, rawPath);
      const res = app.pocket.notesInkRecognition.getPageRecognition(
        id,
        resolved.relPath,
        Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : 1,
        pageKey,
      );
      return noStore(reply).send(res);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/notebooks/recognize', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { path?: unknown; page?: unknown; pageKey?: unknown; backfill?: unknown };
    try {
      const ws = app.pocket.docWorkspaces.get(id);
      if (!ws || ws.kind !== 'notes') {
        throw new DocWorkspaceNotFoundError(`Notes vault not found: ${id}`);
      }
      if (!app.pocket.notesInkRecognition.isVaultEnabled(id)) {
        const model = app.pocket.notesInkRecognition.describeConfiguredModel();
        throw new InkRecognitionError(
          'Handwriting recognition is off for this vault.',
          'recognition_disabled',
          403,
          {
            configured: model.configured,
            modelLabel: model.modelLabel,
            providerLabel: model.providerLabel,
            providerBaseUrl: model.providerBaseUrl,
          },
        );
      }
      if (body.backfill === true) {
        const queued = app.pocket.notesInkRecognition.scheduleVaultBackfill(id);
        return noStore(reply).send({ ok: true, queued });
      }
      const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
      const pageKey = typeof body.pageKey === 'string' && body.pageKey.trim() ? body.pageKey.trim() : undefined;
      const pageNum = body.page !== undefined ? Number(body.page) : pageKey ? 1 : Number.NaN;
      if (!rawPath || (!pageKey && (!Number.isInteger(pageNum) || pageNum < 1))) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Provide { path, page } or { path, pageKey } or { backfill: true }.' },
        });
      }
      const resolved = app.pocket.docWorkspaces.resolveExistingPath(id, rawPath);
      const res = await app.pocket.notesInkRecognition.recognizePageNow(
        id,
        resolved.relPath,
        Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : 1,
        pageKey,
      );
      return noStore(reply).send(res);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  app.post('/api/notes/vaults/:id/notebooks/convert-to-text', async (request, reply) => {
    if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = ConvertInkToTextRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid convert-to-text body.' },
      });
    }
    try {
      const resolved = app.pocket.docWorkspaces.resolveExistingPath(id, parsed.data.path);
      const result = await app.pocket.notesInkRecognition.convertStrokesToText(
        id,
        resolved.relPath,
        parsed.data.page,
        parsed.data.strokeIds,
        parsed.data.pageKey,
      );
      return noStore(reply).send(result);
    } catch (err) {
      return mapNotesError(reply, err);
    }
  });

  // ---- PA-194 (Notes 7): Image paste/drop via attachment landing rules ----
  // ---- PA-296 (Ink Notebooks 1): Raw PDF upload for notebook import ----
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => {
      done(null, payload);
    });

    scope.post('/api/notes/vaults/:id/notebooks/import-pdf', async (request, reply) => {
      if (refuseDisallowedAnnotationPrincipal(request, reply)) return reply;
      const { id } = request.params as { id: string };
      const query = request.query as { name?: unknown; dir?: unknown; pdfName?: unknown };
      const rawName = typeof query.name === 'string' ? query.name.trim() : '';
      if (!rawName) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Missing required name query parameter.' },
        });
      }
      if (rawName.length > MAX_ATTACHMENT_NAME_CHARS) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: `Notebook name exceeds maximum length (${MAX_ATTACHMENT_NAME_CHARS} chars).`,
          },
        });
      }
      const dir = typeof query.dir === 'string' ? query.dir.trim() : '';
      const pdfName =
        typeof query.pdfName === 'string' && query.pdfName.trim() ? query.pdfName.trim() : undefined;
      const declared = Number(request.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_INK_NOTEBOOK_PDF_BYTES) {
        reply.header('connection', 'close');
        return reply.code(413).send({
          error: {
            code: 'too_large',
            message: `PDF exceeds maximum allowed size (${Math.round(MAX_INK_NOTEBOOK_PDF_BYTES / (1024 * 1024))} MiB).`,
          },
        });
      }
      const body = request.body as Readable | Buffer | string | undefined;
      if (!body) {
        return reply.code(400).send({
          error: { code: 'invalid_pdf', message: 'The request has no PDF body.' },
        });
      }
      const source: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array> =
        Buffer.isBuffer(body)
          ? [body]
          : typeof body === 'string'
            ? [Buffer.from(body)]
            : body;

      try {
        const result = await app.pocket.notesInkNotebooks.importPdfNotebook(id, {
          name: rawName,
          dir,
          pdfName,
          source,
          maxBytes: MAX_INK_NOTEBOOK_PDF_BYTES,
        });
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    });

    scope.post('/api/notes/vaults/:id/attachments', async (request, reply) => {
      const { id } = request.params as { id: string };
      const query = request.query as { name?: unknown; notePath?: unknown };
      const rawName = typeof query.name === 'string' ? query.name : '';
      if (rawName.length > MAX_ATTACHMENT_NAME_CHARS) {
        return reply.code(400).send({
          error: {
            code: 'attachment_invalid',
            message: `File name exceeds maximum length (${MAX_ATTACHMENT_NAME_CHARS} chars).`,
          },
        });
      }
      const notePath = typeof query.notePath === 'string' && query.notePath.trim() ? query.notePath.trim() : undefined;
      const declared = Number(request.headers['content-length']);
      if (Number.isFinite(declared) && declared > LIMITS.maxAttachmentBytes) {
        reply.header('connection', 'close');
        return reply.code(413).send({
          error: {
            code: 'attachment_too_large',
            message: tooLargeMessage(LIMITS.maxAttachmentBytes),
          },
        });
      }

      const body = request.body as Readable | Buffer | string | undefined;
      if (!body) {
        return reply.code(400).send({
          error: { code: 'attachment_invalid', message: 'The request has no file body.' },
        });
      }
      const source: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array> =
        Buffer.isBuffer(body)
          ? [body]
          : typeof body === 'string'
            ? [Buffer.from(body)]
            : body;

      const contentTypeHeader = request.headers['content-type'];
      const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;

      try {
        const result = await app.pocket.notesVaults.landNoteAttachment(id, {
          rawName,
          contentType,
          notePath,
          source,
          maxBytes: LIMITS.maxAttachmentBytes,
        });
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapNotesError(reply, err);
      }
    });
  });
};
