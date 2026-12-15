import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  PAGE_WATCH_NO_QUESTION_SENTINEL,
  plannerModelHasCapability,
  sanitizeUntrustedText,
  type CreatePageWatchRequest,
  type ExtractedPageQuestion,
  type ManualPageWatchQuestionRequest,
  type ManualPageWatchQuestionResponse,
  type PageBlock,
  type PageDelta,
  type PageDeltaEvent,
  type PageWatchConfigResponse,
  type PageWatchQuestionActionResponse,
  type PageWatchQuestionListResponse,
  type PageWatchSessionSummary,
  type PageWatchSpeechMode,
  type PageWatchTrackedQuestion,
  type PostPageWatchDeltaResponse,
} from '@pocketagent/protocol';
import type { Config } from '../config/index.js';
import type { Db, PageWatchRow, PageWatchSeenQuestionRow } from '../db/index.js';
import type { PlannerChatService } from '../planner/chats.js';
import { readPlannerModels } from '../planner/store.js';
import type { SkillRegistryService } from '../planner/skills.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import { resolveVoiceSttTarget } from '../voice/voice-provider-client.js';
import {
  MAX_RECENT_SPEECH_LINES,
  buildAnswerPrompt,
  buildExtractionMessages,
  buildManualQuestionPrompt,
  buildSingleCallSpeechPrompt,
  formatSafeTabDisplayLabel,
  isNearDuplicateQuestion,
  parseExtractedQuestions,
  questionFingerprint,
  questionTokens,
  resolveSpeakerForSource,
  sanitizePageUrlForPrompt,
  sanitizeRegionLabel,
  sanitizeTabTitleForPrompt,
  type SpeechContextLine,
} from './fence.js';
import { listPresetsForWorkspace, resolvePresetForWorkspace } from './presets.js';

export class PageWatchError extends Error {
  override readonly name = 'PageWatchError';
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'stopped' | 'conflict',
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface PageWatchServiceOptions {
  db: Db;
  config?: Partial<Pick<Config, 'liveSttUrl' | 'liveSttModel' | 'settingsEncKey'>>;
  plannerWorkspaces: PlannerWorkspaceRegistry;
  plannerChats: PlannerChatService;
  skills: SkillRegistryService;
  logger: FastifyBaseLogger;
  /** Minimum extraction confidence to dispatch an answer turn (default 0.5). */
  minQuestionConfidence?: number;
  /** Timeout for Stage-1 fast extraction LLM call in ms (default 20_000). */
  extractionTimeoutMs?: number;
}

/**
 * PA-215 / PA-216 / PA-217: Page Watch orchestration service.
 *
 * A watch is a real Pocket Agent chat:
 * - Creating a watch creates a chat in the chosen Pocket Agent workspace and
 *   marks it in `page_watches`, which restricts that chat to read-only tools
 *   (`PlannerChatService.setPageWatchChatChecker`) and never sets
 *   `skipToolApprovalsEnabled`.
 * - Several tabs and audio sources can feed one watch; integer tab IDs are
 *   tracked in `page_watch_tabs` (zero page text in SQLite) and every delta
 *   carries a sanitized tab label inside its nonce fence and transcript card.
 * - Each non-baseline DOM/speech delta appends a `page_delta` event to the
 *   chat transcript (never persisted to SQLite, never logged), runs Stage-1
 *   fast-model JSON question extraction (or single-call speech mode) with
 *   `sanitizeUntrustedText` + nonce fencing, deduplicates against seen and
 *   dismissed questions, and dispatches each new question as a normal Pocket
 *   Agent turn on the chat's main model.
 * - Manual "Answer this" selections bypass Stage-1 extraction while keeping
 *   full `sanitizeUntrustedText` + per-delivery nonce fencing.
 * - Pin / dismiss state is persisted as sha256 digests + state in
 *   `page_watch_seen_questions` (zero page text in SQLite), and dismissed
 *   questions are never re-extracted.
 * - Page text is NEVER logged: only watch id, chat id, delta byte size, and
 *   item counts ever reach the logger.
 */
export class PageWatchService {
  private readonly minConfidence: number;
  private readonly extractionTimeoutMs: number;
  /** Cached set of chat IDs belonging to Page Watch for fast synchronous checks. */
  private readonly watchChatIds = new Set<string>();
  /** In-memory token sets for fuzzy near-duplicate filtering within a live watch. */
  private readonly seenTokenSetsByWatch = new Map<string, Set<string>[]>();
  /** In-memory token sets for dismissed questions so near-duplicate rephrasings stay suppressed. */
  private readonly dismissedTokenSetsByWatch = new Map<string, Set<string>[]>();
  /** In-memory tracked question cards for the live side panel (never stored in SQLite). */
  private readonly trackedQuestionsByWatch = new Map<string, PageWatchTrackedQuestion[]>();
  /** In-memory rolling speech context (last MAX_RECENT_SPEECH_LINES sanitized utterances per watch, never stored in SQLite or logged). */
  private readonly recentSpeechByWatch = new Map<string, SpeechContextLine[]>();
  /** Optional per-watch speech mode override supplied at `createWatch`. */
  private readonly speechModeOverrideByWatch = new Map<string, PageWatchSpeechMode>();
  /** Per-watch serialized turn dispatch chain so each extracted question gets its own turn. */
  private readonly dispatchChains = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly opts: PageWatchServiceOptions) {
    this.minConfidence = opts.minQuestionConfidence ?? 0.5;
    this.extractionTimeoutMs = opts.extractionTimeoutMs ?? 20_000;

    // Hydrate known watch chat IDs so read-only enforcement survives restarts.
    const rows = this.opts.db.prepare('SELECT chat_id FROM page_watches').all() as Array<{
      chat_id: string;
    }>;
    for (const row of rows) {
      this.watchChatIds.add(row.chat_id);
    }
  }

  /** True when `chatId` was created by Page Watch (enforces read-only tools). */
  isWatchChat(chatId: string): boolean {
    if (this.watchChatIds.has(chatId)) return true;
    const row = this.opts.db
      .prepare('SELECT 1 AS ok FROM page_watches WHERE chat_id = ?')
      .get(chatId) as { ok: number } | undefined;
    if (row) {
      this.watchChatIds.add(chatId);
      return true;
    }
    return false;
  }

  /** Configuration payload for the paired extension side panel. */
  async getConfig(): Promise<PageWatchConfigResponse> {
    const workspaces = this.opts.plannerWorkspaces.list();
    const defaultWs = workspaces.find((w) => w.isDefault) ?? workspaces[0] ?? null;
    return {
      agents: workspaces.map((w) => ({ id: w.id, name: w.name })),
      presets: await listPresetsForWorkspace(this.opts.skills, defaultWs?.id ?? null),
      activeWatches: this.listWatches('active'),
      voiceEnabled: Boolean(
        resolveVoiceSttTarget(this.opts.db, this.opts.config?.settingsEncKey, this.opts.config),
      ),
    };
  }

  listWatches(status?: 'active' | 'stopped'): PageWatchSessionSummary[] {
    const rows = (
      status
        ? this.opts.db
            .prepare('SELECT * FROM page_watches WHERE status = ? ORDER BY created_at DESC')
            .all(status)
        : this.opts.db.prepare('SELECT * FROM page_watches ORDER BY created_at DESC LIMIT 50').all()
    ) as PageWatchRow[];
    return rows.map((row) => this.summaryOf(row));
  }

  getWatch(id: string): PageWatchSessionSummary | null {
    const row = this.readWatchRow(id);
    return row ? this.summaryOf(row) : null;
  }

  async createWatch(req: CreatePageWatchRequest, now = Date.now()): Promise<PageWatchSessionSummary> {
    const workspaces = this.opts.plannerWorkspaces.list();
    const workspace = req.agentId
      ? this.opts.plannerWorkspaces.get(req.agentId)
      : workspaces.find((w) => w.isDefault) ?? workspaces[0] ?? null;
    if (!workspace) {
      throw new PageWatchError('Pocket Agent not found.', 'not_found', 404);
    }

    const preset = await resolvePresetForWorkspace(this.opts.skills, workspace.id, req.preset);

    // Safe title derived only from trusted preset name (never raw untrusted page text).
    // Deliberately never passes `skipToolApprovals`.
    const effectiveModelId =
      req.modelId ??
      workspace.defaultModelId ??
      readPlannerModels(this.opts.db).find((m) => plannerModelHasCapability(m, 'chat'))?.id ??
      undefined;
    const title = `Page Watch · ${preset.name}`;
    const chat = this.opts.plannerChats.create({
      workspaceId: workspace.id,
      title,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
    });

    const id = crypto.randomUUID();
    this.opts.db
      .prepare(
        `INSERT INTO page_watches
           (id, chat_id, workspace_id, preset, extraction_model_id, status, tab_id, delta_count, question_count, created_at, last_delta_at, stopped_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, 0, 0, ?, NULL, NULL)`,
      )
      .run(
        id,
        chat.id,
        workspace.id,
        preset.slug,
        req.extractionModelId ?? null,
        req.tabId ?? null,
        now,
      );

    if (typeof req.tabId === 'number' && req.tabId >= 0) {
      this.recordWatchTab(id, req.tabId, now);
    }

    this.watchChatIds.add(chat.id);
    if (req.speechMode) {
      this.speechModeOverrideByWatch.set(id, req.speechMode);
    }
    this.opts.logger.info(
      { watchId: id, chatId: chat.id, workspaceId: workspace.id, preset: preset.slug },
      'page watch started',
    );
    const created = this.readWatchRow(id);
    if (!created) throw new Error('Just-created page watch could not be read back.');
    return this.summaryOf(created);
  }

  stopWatch(id: string, now = Date.now()): PageWatchSessionSummary {
    const existing = this.readWatchRow(id);
    if (!existing) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }
    if (existing.status !== 'stopped') {
      this.opts.db
        .prepare(`UPDATE page_watches SET status = 'stopped', stopped_at = ? WHERE id = ?`)
        .run(now, id);
      this.recentSpeechByWatch.delete(id);
      this.speechModeOverrideByWatch.delete(id);
      this.opts.logger.info(
        {
          watchId: id,
          chatId: existing.chat_id,
          deltaCount: existing.delta_count,
          questionCount: existing.question_count,
        },
        'page watch stopped',
      );
    }
    const updated = this.readWatchRow(id)!;
    return this.summaryOf(updated);
  }

  /**
   * PA-217: Return live tracked questions for the side panel (pinned first,
   * then active newest-first; dismissed items excluded and counted separately).
   */
  listQuestions(watchId: string): PageWatchQuestionListResponse {
    const watch = this.readWatchRow(watchId);
    if (!watch) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }

    const dismissedRow = this.opts.db
      .prepare(`SELECT COUNT(*) AS cnt FROM page_watch_seen_questions WHERE watch_id = ? AND state = 'dismissed'`)
      .get(watchId) as { cnt: number };

    const tracked = this.trackedQuestionsByWatch.get(watchId) ?? [];
    const visible = tracked
      .filter((q) => !q.dismissed)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });

    return {
      watchId,
      questions: visible,
      dismissedCount: dismissedRow.cnt,
    };
  }

  /**
   * PA-217: "Answer this" manual question from selected text.
   * Bypasses Stage-1 extraction completely while enforcing full untrusted-text
   * sanitization + per-delivery nonce fencing, read-only tools, and zero page
   * text logging / SQLite storage.
   */
  async submitManualQuestion(
    watchId: string,
    req: ManualPageWatchQuestionRequest,
    now = Date.now(),
  ): Promise<ManualPageWatchQuestionResponse> {
    const watch = this.readWatchRow(watchId);
    if (!watch) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }
    if (watch.status !== 'active') {
      throw new PageWatchError('Page watch has already stopped.', 'stopped', 409);
    }
    if (!this.opts.plannerChats.get(watch.chat_id)) {
      throw new PageWatchError('Underlying chat no longer exists.', 'not_found', 404);
    }

    const cleanText = sanitizeUntrustedText(req.text).trim().slice(0, 4000);
    if (!cleanText) {
      throw new PageWatchError('Selected text is empty after sanitization.', 'invalid', 400);
    }

    if (typeof req.tabId === 'number' && req.tabId >= 0) {
      this.recordWatchTab(watchId, req.tabId, now);
    }

    const preset = await resolvePresetForWorkspace(this.opts.skills, watch.workspace_id, watch.preset);
    const questionId = `pwq_${crypto.randomBytes(6).toString('hex')}`;
    const fp = questionFingerprint(cleanText);

    // Record digest in SQLite (zero page text). An explicit human "Answer this"
    // gesture intentionally answers the selection even if previously seen.
    this.opts.db
      .prepare(
        `INSERT INTO page_watch_seen_questions (watch_id, fingerprint, question_id, state, created_at, updated_at)
         VALUES (?, ?, ?, 'active', ?, ?)
         ON CONFLICT(watch_id, fingerprint) DO UPDATE
           SET question_id = excluded.question_id,
               state = 'active',
               updated_at = excluded.updated_at`,
      )
      .run(watchId, fp, questionId, now, now);

    this.opts.db
      .prepare('UPDATE page_watches SET question_count = question_count + 1, last_delta_at = ? WHERE id = ?')
      .run(now, watchId);

    const seenTokenSets = this.seenTokenSetsByWatch.get(watchId) ?? [];
    seenTokenSets.push(questionTokens(cleanText));
    this.seenTokenSetsByWatch.set(watchId, seenTokenSets);

    const tracked: PageWatchTrackedQuestion = {
      id: questionId,
      text: cleanText,
      source: 'manual',
      tabId: typeof req.tabId === 'number' ? req.tabId : null,
      tabLabel:
        typeof req.tabId === 'number' || req.title || req.url
          ? formatSafeTabDisplayLabel({ tabId: req.tabId, title: req.title, url: req.url })
          : null,
      state: 'active',
      pinned: false,
      dismissed: false,
      createdAt: now,
      updatedAt: now,
    };
    this.upsertTrackedQuestion(watchId, tracked);

    const { prompt } = buildManualQuestionPrompt({
      selectedText: cleanText,
      questionId,
      answerInstructions: preset.answerPrompt,
      presetName: preset.name,
      tabId: req.tabId,
      url: req.url,
      title: req.title,
    });
    this.enqueueAnswerTurn(watchId, watch.chat_id, prompt);

    // Log ONLY safe metadata — never selected text, title, or URL query strings.
    this.opts.logger.info(
      {
        watchId,
        chatId: watch.chat_id,
        questionId,
        tabId: req.tabId ?? null,
        textBytes: Buffer.byteLength(cleanText, 'utf8'),
      },
      'page watch manual question queued',
    );

    return {
      ok: true,
      watchId,
      chatId: watch.chat_id,
      question: tracked,
    };
  }

  /**
   * PA-217: Pin or unpin a tracked question in the watch's side panel.
   */
  pinQuestion(
    watchId: string,
    questionId: string,
    pinned: boolean,
    now = Date.now(),
  ): PageWatchQuestionActionResponse {
    const watch = this.readWatchRow(watchId);
    if (!watch) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }

    const row = this.opts.db
      .prepare('SELECT * FROM page_watch_seen_questions WHERE watch_id = ? AND question_id = ?')
      .get(watchId, questionId) as PageWatchSeenQuestionRow | undefined;
    if (!row) {
      throw new PageWatchError('Question not found for this watch.', 'not_found', 404);
    }
    if (row.state === 'dismissed') {
      throw new PageWatchError('Cannot pin a dismissed question.', 'conflict', 409);
    }

    const nextState: 'active' | 'pinned' = pinned ? 'pinned' : 'active';
    this.opts.db
      .prepare(
        'UPDATE page_watch_seen_questions SET state = ?, updated_at = ? WHERE watch_id = ? AND question_id = ?',
      )
      .run(nextState, now, watchId, questionId);

    const list = this.trackedQuestionsByWatch.get(watchId);
    if (list) {
      const item = list.find((q) => q.id === questionId);
      if (item) {
        item.state = nextState;
        item.pinned = pinned;
        item.updatedAt = now;
      }
    }

    this.opts.logger.info({ watchId, questionId, pinned }, 'page watch question pin updated');
    return {
      ok: true,
      watchId,
      questionId,
      state: nextState,
      pinned,
      dismissed: false,
    };
  }

  /**
   * PA-217: Dismiss a question in the watch's side panel. Dismissed questions
   * are marked `state = 'dismissed'` in `page_watch_seen_questions` (sha256
   * digest only) and added to the in-memory dismissed token set so neither exact
   * repeats nor near-duplicate rephrasings are ever re-extracted.
   */
  dismissQuestion(
    watchId: string,
    questionId: string,
    now = Date.now(),
  ): PageWatchQuestionActionResponse {
    const watch = this.readWatchRow(watchId);
    if (!watch) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }

    const row = this.opts.db
      .prepare('SELECT * FROM page_watch_seen_questions WHERE watch_id = ? AND question_id = ?')
      .get(watchId, questionId) as PageWatchSeenQuestionRow | undefined;
    if (!row) {
      throw new PageWatchError('Question not found for this watch.', 'not_found', 404);
    }

    this.opts.db
      .prepare(
        `UPDATE page_watch_seen_questions SET state = 'dismissed', updated_at = ? WHERE watch_id = ? AND question_id = ?`,
      )
      .run(now, watchId, questionId);

    const list = this.trackedQuestionsByWatch.get(watchId);
    if (list) {
      const item = list.find((q) => q.id === questionId);
      if (item) {
        item.state = 'dismissed';
        item.pinned = false;
        item.dismissed = true;
        item.updatedAt = now;
        const dismissedTokens = this.dismissedTokenSetsByWatch.get(watchId) ?? [];
        dismissedTokens.push(questionTokens(item.text));
        this.dismissedTokenSetsByWatch.set(watchId, dismissedTokens);
      }
    }

    this.opts.logger.info({ watchId, questionId }, 'page watch question dismissed');
    return {
      ok: true,
      watchId,
      questionId,
      state: 'dismissed',
      pinned: false,
      dismissed: true,
    };
  }

  /**
   * Ingest one DOM or speech delta from the extension:
   * - Never logs page text (counts/sizes/ids only)
   * - Baseline snapshots update telemetry without running LLM extraction
   * - Non-baseline deltas append a `page_delta` card to the chat transcript,
   *   extract questions via the fast model + preset extraction prompt (or run
   *   single-call speech mode), deduplicate against seen and dismissed
   *   questions, and enqueue one normal chat turn per new question.
   */
  async ingestDelta(
    watchId: string,
    delta: PageDelta,
    now = Date.now(),
  ): Promise<PostPageWatchDeltaResponse> {
    const watch = this.readWatchRow(watchId);
    if (!watch) {
      throw new PageWatchError('Page watch not found.', 'not_found', 404);
    }
    if (watch.status !== 'active') {
      throw new PageWatchError('Page watch has already stopped.', 'stopped', 409);
    }
    if (!this.opts.plannerChats.get(watch.chat_id)) {
      throw new PageWatchError('Underlying chat no longer exists.', 'not_found', 404);
    }

    const deltaBytes =
      delta.diagnostics?.deltaBytes ??
      Buffer.byteLength(
        JSON.stringify({ added: delta.added, updated: delta.updated, text: delta.text ?? '' }),
        'utf8',
      );

    // Log ONLY safe metadata — never page text, title, or query strings (PA-213 invariant).
    this.opts.logger.info(
      {
        watchId,
        chatId: watch.chat_id,
        source: delta.source,
        tabId: delta.tabId,
        seq: delta.seq,
        baseline: delta.baseline === true,
        addedCount: delta.added.length,
        updatedCount: delta.updated.length,
        removedCount: delta.removedKeys.length,
        deltaBytes,
      },
      'page watch delta received',
    );

    this.opts.db
      .prepare(
        `UPDATE page_watches
           SET delta_count = delta_count + 1,
               last_delta_at = ?,
               tab_id = COALESCE(tab_id, ?)
         WHERE id = ?`,
      )
      .run(now, delta.tabId, watchId);
    this.recordWatchTab(watchId, delta.tabId, now);

    // Baseline / re-baseline captures establish the snapshot without extracting questions.
    if (delta.baseline === true) {
      return {
        ok: true,
        watchId,
        chatId: watch.chat_id,
        baseline: true,
        extractedCount: 0,
        dispatchedCount: 0,
        deduplicatedCount: 0,
        dismissedDedupCount: 0,
        questions: [],
      };
    }

    const hasSubstantiveContent =
      delta.added.length > 0 ||
      delta.updated.length > 0 ||
      (typeof delta.text === 'string' && delta.text.trim().length > 0);

    if (!hasSubstantiveContent) {
      return {
        ok: true,
        watchId,
        chatId: watch.chat_id,
        baseline: false,
        extractedCount: 0,
        dispatchedCount: 0,
        deduplicatedCount: 0,
        dismissedDedupCount: 0,
        questions: [],
      };
    }

    const speaker = resolveSpeakerForSource(delta.source, delta.speaker);
    const safeTitle = sanitizeTabTitleForPrompt(delta.title);
    const safeRegion = sanitizeRegionLabel(delta.diagnostics?.regionLabel);
    const tabLabel = formatSafeTabDisplayLabel({
      tabId: delta.tabId,
      title: safeTitle,
      url: delta.url,
    });

    // Persist `page_delta` into the chat transcript (and notify live observers).
    const pageDeltaEvent: PageDeltaEvent = {
      kind: 'page_delta',
      id: crypto.randomUUID(),
      source: delta.source,
      ...(speaker ? { speaker } : {}),
      tabId: delta.tabId,
      url: sanitizePageUrlForPrompt(delta.url),
      ...(safeTitle ? { title: safeTitle } : {}),
      ...(safeRegion ? { regionLabel: safeRegion } : {}),
      seq: delta.seq,
      capturedAt: delta.capturedAt,
      added: delta.added,
      updated: delta.updated,
      removedKeys: delta.removedKeys,
      ...(delta.text ? { text: delta.text } : {}),
    };
    await this.opts.plannerChats.appendPageDelta(watch.chat_id, pageDeltaEvent);

    const preset = await resolvePresetForWorkspace(this.opts.skills, watch.workspace_id, watch.preset);
    const isSpeech = delta.source === 'tab-audio' || delta.source === 'mic';
    const effectiveSpeechMode: PageWatchSpeechMode =
      this.speechModeOverrideByWatch.get(watchId) ?? preset.speechMode;

    // PA-214 / PA-216: speech deltas on single-call presets bypass Stage-1 JSON
    // extraction and run a single streaming call with the `NO_QUESTION` sentinel
    // to stay within the <= 2.0 s p50 end-of-speech latency budget.
    if (isSpeech && effectiveSpeechMode === 'single-call' && delta.text?.trim()) {
      const speechSource = delta.source as 'tab-audio' | 'mic';
      const resolvedSpeaker = speaker ?? (speechSource === 'mic' ? 'user' : 'other');

      // PA-217: suppress spoken utterances matching a dismissed question before any LLM call.
      const speechFp = questionFingerprint(delta.text);
      const existingSpeechRow = this.opts.db
        .prepare('SELECT state FROM page_watch_seen_questions WHERE watch_id = ? AND fingerprint = ?')
        .get(watchId, speechFp) as { state: string } | undefined;
      const dismissedTokenSets = this.dismissedTokenSetsByWatch.get(watchId) ?? [];
      if (
        existingSpeechRow?.state === 'dismissed' ||
        isNearDuplicateQuestion(delta.text, dismissedTokenSets)
      ) {
        this.opts.logger.info(
          { watchId, chatId: watch.chat_id, source: speechSource, speaker: resolvedSpeaker },
          'page watch single-call speech suppressed (dismissed question)',
        );
        return {
          ok: true,
          watchId,
          chatId: watch.chat_id,
          baseline: false,
          extractedCount: 0,
          dispatchedCount: 0,
          deduplicatedCount: 1,
          dismissedDedupCount: 1,
          questions: [],
          mode: 'single-call',
        };
      }

      const priorLines = [...(this.recentSpeechByWatch.get(watchId) ?? [])];

      const { prompt } = buildSingleCallSpeechPrompt({
        transcript: delta.text,
        source: speechSource,
        speaker: resolvedSpeaker,
        recentLines: priorLines,
        extractionInstructions: preset.extractionPrompt,
        answerInstructions: preset.answerPrompt,
        presetName: preset.name,
        url: delta.url,
        tabId: delta.tabId,
        title: safeTitle,
      });

      const nextLines: SpeechContextLine[] = [
        ...priorLines.slice(-(MAX_RECENT_SPEECH_LINES - 1)),
        { source: speechSource, speaker: resolvedSpeaker, text: delta.text.slice(0, 1000) },
      ];
      this.recentSpeechByWatch.set(watchId, nextLines);

      const cleanSpeechText = sanitizeUntrustedText(delta.text).trim().slice(0, 4000);
      this.enqueueAnswerTurn(watchId, watch.chat_id, prompt, {
        suppressIfSentinel: PAGE_WATCH_NO_QUESTION_SENTINEL,
        incrementQuestionOnReply: true,
        onReplied: () => {
          if (!cleanSpeechText) return;
          const qId = `pwq_${crypto.randomBytes(6).toString('hex')}`;
          const ts = Date.now();
          this.opts.db
            .prepare(
              `INSERT OR IGNORE INTO page_watch_seen_questions (watch_id, fingerprint, question_id, state, created_at, updated_at)
               VALUES (?, ?, ?, 'active', ?, ?)`,
            )
            .run(watchId, speechFp, qId, ts, ts);
          const seenTokens = this.seenTokenSetsByWatch.get(watchId) ?? [];
          seenTokens.push(questionTokens(cleanSpeechText));
          this.seenTokenSetsByWatch.set(watchId, seenTokens);
          this.upsertTrackedQuestion(watchId, {
            id: qId,
            text: cleanSpeechText,
            source: speechSource,
            tabId: delta.tabId,
            tabLabel,
            state: 'active',
            pinned: false,
            dismissed: false,
            createdAt: ts,
            updatedAt: ts,
          });
        },
      });

      this.opts.logger.info(
        {
          watchId,
          chatId: watch.chat_id,
          source: speechSource,
          speaker: resolvedSpeaker,
          mode: 'single-call',
        },
        'page watch single-call speech turn queued',
      );

      return {
        ok: true,
        watchId,
        chatId: watch.chat_id,
        baseline: false,
        extractedCount: 0,
        dispatchedCount: 1,
        deduplicatedCount: 0,
        dismissedDedupCount: 0,
        questions: [],
        mode: 'single-call',
      };
    }

    // Stage 1: fast-model JSON question extraction with nonce-fenced untrusted delta.
    const { messages } = buildExtractionMessages({
      delta,
      extractionInstructions: preset.extractionPrompt,
    });

    let extracted: ExtractedPageQuestion[] = [];
    try {
      const completion = await this.opts.plannerChats.completeFastPrompt({
        chatId: watch.chat_id,
        modelRef: watch.extraction_model_id,
        messages,
        signal: AbortSignal.timeout(this.extractionTimeoutMs),
      });
      if (completion?.content) {
        extracted = parseExtractedQuestions(completion.content).filter(
          (q) => q.confidence >= this.minConfidence,
        );
      }
    } catch (err) {
      this.opts.logger.warn(
        { watchId, chatId: watch.chat_id, error: err instanceof Error ? err.message : String(err) },
        'page watch question extraction failed',
      );
      return {
        ok: true,
        watchId,
        chatId: watch.chat_id,
        baseline: false,
        extractedCount: 0,
        dispatchedCount: 0,
        deduplicatedCount: 0,
        dismissedDedupCount: 0,
        questions: [],
      };
    }

    // Deduplicate against seen & dismissed questions (exact sha256 in SQLite + in-memory fuzzy token overlap).
    const accepted: ExtractedPageQuestion[] = [];
    const acceptedTracked: PageWatchTrackedQuestion[] = [];
    let deduplicatedCount = 0;
    let dismissedDedupCount = 0;
    const seenTokenSets = this.seenTokenSetsByWatch.get(watchId) ?? [];
    const dismissedTokenSets = this.dismissedTokenSetsByWatch.get(watchId) ?? [];

    for (const q of extracted) {
      const fp = questionFingerprint(q.text);
      const existingRow = this.opts.db
        .prepare('SELECT state FROM page_watch_seen_questions WHERE watch_id = ? AND fingerprint = ?')
        .get(watchId, fp) as { state: string } | undefined;

      if (existingRow) {
        deduplicatedCount++;
        if (existingRow.state === 'dismissed') dismissedDedupCount++;
        continue;
      }
      if (isNearDuplicateQuestion(q.text, dismissedTokenSets)) {
        deduplicatedCount++;
        dismissedDedupCount++;
        continue;
      }
      if (isNearDuplicateQuestion(q.text, seenTokenSets)) {
        deduplicatedCount++;
        continue;
      }

      const questionId = `pwq_${crypto.randomBytes(6).toString('hex')}`;
      this.opts.db
        .prepare(
          `INSERT OR IGNORE INTO page_watch_seen_questions (watch_id, fingerprint, question_id, state, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?)`,
        )
        .run(watchId, fp, questionId, now, now);
      seenTokenSets.push(questionTokens(q.text));

      const stamped: ExtractedPageQuestion = {
        ...q,
        id: questionId,
      };
      accepted.push(stamped);

      const tracked: PageWatchTrackedQuestion = {
        id: questionId,
        text: stamped.text,
        source: delta.source,
        tabId: delta.tabId,
        tabLabel,
        state: 'active',
        pinned: false,
        dismissed: false,
        createdAt: now,
        updatedAt: now,
      };
      this.upsertTrackedQuestion(watchId, tracked);
      acceptedTracked.push(tracked);
    }
    this.seenTokenSetsByWatch.set(watchId, seenTokenSets);

    if (accepted.length > 0) {
      this.opts.db
        .prepare('UPDATE page_watches SET question_count = question_count + ? WHERE id = ?')
        .run(accepted.length, watchId);

      // Build lookup map of source blocks so each answer turn sees only the relevant excerpts.
      const blocksByKey = new Map<string, PageBlock>();
      for (const b of [...delta.added, ...delta.updated]) {
        blocksByKey.set(b.key, b);
      }

      for (const question of accepted) {
        const matchedBlocks: PageBlock[] = [];
        for (const ref of question.sourceRefs) {
          const found = blocksByKey.get(ref);
          if (found) matchedBlocks.push(found);
        }
        const sourceBlocks =
          matchedBlocks.length > 0 ? matchedBlocks : [...delta.added, ...delta.updated].slice(0, 4);

        const { prompt } = buildAnswerPrompt({
          question,
          sourceBlocks,
          answerInstructions: preset.answerPrompt,
          presetName: preset.name,
          source: delta.source,
          url: delta.url,
          tabId: delta.tabId,
          title: safeTitle,
          regionLabel: safeRegion,
        });
        this.enqueueAnswerTurn(watchId, watch.chat_id, prompt);
      }
    }

    this.opts.logger.info(
      {
        watchId,
        chatId: watch.chat_id,
        extractedCount: extracted.length,
        deduplicatedCount,
        dismissedDedupCount,
        dispatchedCount: accepted.length,
      },
      'page watch delta processed',
    );

    return {
      ok: true,
      watchId,
      chatId: watch.chat_id,
      baseline: false,
      extractedCount: extracted.length,
      dispatchedCount: accepted.length,
      deduplicatedCount,
      dismissedDedupCount,
      questions: accepted,
      trackedQuestions: acceptedTracked,
      mode: 'two-stage',
    };
  }

  /** Wait for all queued background answer turns (for tests & graceful shutdown). */
  async waitForPendingAnswers(watchId?: string): Promise<void> {
    if (watchId) {
      await this.dispatchChains.get(watchId);
      return;
    }
    await Promise.allSettled([...this.dispatchChains.values()]);
  }

  stop(): void {
    this.stopped = true;
  }

  private upsertTrackedQuestion(watchId: string, item: PageWatchTrackedQuestion): void {
    const list = this.trackedQuestionsByWatch.get(watchId) ?? [];
    const idx = list.findIndex((q) => q.id === item.id);
    if (idx >= 0) {
      list[idx] = item;
    } else {
      list.push(item);
      // Bound in-memory question list per watch to 200 entries (evict oldest unpinned first).
      if (list.length > 200) {
        const unpinnedIdx = list.findIndex((q) => !q.pinned);
        list.splice(unpinnedIdx >= 0 ? unpinnedIdx : 0, 1);
      }
    }
    this.trackedQuestionsByWatch.set(watchId, list);
  }

  private recordWatchTab(watchId: string, tabId: number, now: number): void {
    if (!Number.isInteger(tabId) || tabId < 0) return;
    this.opts.db
      .prepare('INSERT OR IGNORE INTO page_watch_tabs (watch_id, tab_id, added_at) VALUES (?, ?, ?)')
      .run(watchId, tabId, now);
  }

  private readWatchTabIds(watchId: string): number[] {
    const rows = this.opts.db
      .prepare('SELECT tab_id FROM page_watch_tabs WHERE watch_id = ? ORDER BY added_at ASC, tab_id ASC')
      .all(watchId) as Array<{ tab_id: number }>;
    return rows.map((r) => r.tab_id);
  }

  /**
   * Serializes answer turns per watch so each extracted question becomes its
   * own normal Pocket Agent turn (`user_prompt` -> streamed `text_delta` ->
   * `text` -> `turn_complete`), waiting cleanly if a human or prior question
   * turn is currently running in that chat.
   */
  private enqueueAnswerTurn(
    watchId: string,
    chatId: string,
    prompt: string,
    turnOpts: {
      suppressIfSentinel?: string;
      incrementQuestionOnReply?: boolean;
      onReplied?: () => void;
    } = {},
  ): void {
    const prev = this.dispatchChains.get(watchId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.stopped) return;
        const row = this.readWatchRow(watchId);
        if (!row || row.status !== 'active') return;
        if (!this.opts.plannerChats.get(chatId)) return;

        // If another turn (e.g. human follow-up) is in flight, wait until idle.
        if (this.opts.plannerChats.isBusy(chatId)) {
          await new Promise<void>((resolve) => {
            this.opts.plannerChats.whenIdle(chatId, resolve);
          });
        }
        if (this.stopped) return;
        const stillActive = this.readWatchRow(watchId);
        if (!stillActive || stillActive.status !== 'active') return;

        let suppressed = false;
        let sawTurnEvent = false;
        try {
          for await (const _event of this.opts.plannerChats.sendMessage(chatId, prompt, {
            ...(turnOpts.suppressIfSentinel
              ? {
                  suppressIfSentinel: turnOpts.suppressIfSentinel,
                  onSentinelSuppressed: () => {
                    suppressed = true;
                  },
                }
              : {}),
          })) {
            sawTurnEvent = true;
            // Drained in background — every event (including `text_delta`) is
            // already forwarded to per-chat observers via `PlannerChatService`.
          }
          if (turnOpts.incrementQuestionOnReply && !suppressed && sawTurnEvent) {
            this.opts.db
              .prepare('UPDATE page_watches SET question_count = question_count + 1 WHERE id = ?')
              .run(watchId);
          }
          if (!suppressed && sawTurnEvent && turnOpts.onReplied) {
            turnOpts.onReplied();
          }
          if (suppressed) {
            this.opts.logger.info(
              { watchId, chatId, sentinel: turnOpts.suppressIfSentinel },
              'page watch single-call speech suppressed (no question)',
            );
          }
        } catch (err) {
          this.opts.logger.warn(
            { watchId, chatId, error: err instanceof Error ? err.message : String(err) },
            'page watch answer turn failed',
          );
        }
      });

    this.dispatchChains.set(watchId, next);
    void next.finally(() => {
      if (this.dispatchChains.get(watchId) === next) {
        this.dispatchChains.delete(watchId);
      }
    });
  }

  private readWatchRow(id: string): PageWatchRow | null {
    const row = this.opts.db.prepare('SELECT * FROM page_watches WHERE id = ?').get(id) as
      | PageWatchRow
      | undefined;
    return row ?? null;
  }

  private summaryOf(row: PageWatchRow): PageWatchSessionSummary {
    const tabIds = this.readWatchTabIds(row.id);
    if (tabIds.length === 0 && row.tab_id !== null) {
      tabIds.push(row.tab_id);
    }
    return {
      id: row.id,
      chatId: row.chat_id,
      workspaceId: row.workspace_id,
      preset: row.preset,
      status: row.status,
      tabId: row.tab_id,
      tabIds,
      createdAt: row.created_at,
      lastDeltaAt: row.last_delta_at,
      stoppedAt: row.stopped_at,
      deltaCount: row.delta_count,
      questionCount: row.question_count,
    };
  }
}
