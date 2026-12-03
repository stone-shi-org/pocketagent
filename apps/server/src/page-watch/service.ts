import crypto from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  PAGE_WATCH_NO_QUESTION_SENTINEL,
  type CreatePageWatchRequest,
  type ExtractedPageQuestion,
  type PageBlock,
  type PageDelta,
  type PageDeltaEvent,
  type PageWatchConfigResponse,
  type PageWatchSessionSummary,
  type PageWatchSpeechMode,
  type PostPageWatchDeltaResponse,
} from '@pocketagent/protocol';
import type { Config } from '../config/index.js';
import type { Db, PageWatchRow } from '../db/index.js';
import type { PlannerChatService } from '../planner/chats.js';
import { readPlannerModels } from '../planner/store.js';
import type { SkillRegistryService } from '../planner/skills.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import {
  buildAnswerPrompt,
  buildExtractionMessages,
  buildSingleCallSpeechPrompt,
  isNearDuplicateQuestion,
  parseExtractedQuestions,
  questionFingerprint,
  questionTokens,
  resolveSpeakerForSource,
  sanitizePageUrlForPrompt,
  type SpeechContextLine,
} from './fence.js';
import { listPresetsForWorkspace, resolvePresetForWorkspace } from './presets.js';

export class PageWatchError extends Error {
  override readonly name = 'PageWatchError';
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'stopped',
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface PageWatchServiceOptions {
  db: Db;
  config?: Pick<Config, 'liveSttUrl'>;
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
 * PA-215: Page Watch orchestration service.
 *
 * A watch is a real Pocket Agent chat:
 * - Creating a watch creates a chat in the chosen Pocket Agent workspace and
 *   marks it in `page_watches`, which restricts that chat to read-only tools
 *   (`PlannerChatService.setPageWatchChatChecker`) and never sets
 *   `skipToolApprovalsEnabled`.
 * - Each non-baseline DOM/speech delta appends a `page_delta` event to the
 *   chat transcript (never persisted to SQLite, never logged), runs Stage-1
 *   fast-model JSON question extraction with `sanitizeUntrustedText` + nonce
 *   fencing, deduplicates against previously seen questions, and dispatches
 *   each new question as a normal Pocket Agent turn on the chat's main model.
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
  /** In-memory rolling speech context (last 6 sanitized utterances per watch, never stored in SQLite or logged). */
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
      voiceEnabled: Boolean(this.opts.config?.liveSttUrl),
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
    return rows.map(summaryOf);
  }

  getWatch(id: string): PageWatchSessionSummary | null {
    const row = this.readWatchRow(id);
    return row ? summaryOf(row) : null;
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
      req.modelId ?? workspace.defaultModelId ?? readPlannerModels(this.opts.db)[0]?.id ?? undefined;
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
    return summaryOf(created);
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
    return summaryOf(updated);
  }

  /**
   * Ingest one DOM or speech delta from the extension:
   * - Never logs page text (counts/sizes/ids only)
   * - Baseline snapshots update telemetry without running LLM extraction
   * - Non-baseline deltas append a `page_delta` card to the chat transcript,
   *   extract questions via the fast model + preset extraction prompt,
   *   deduplicate against seen questions, and enqueue one normal chat turn per
   *   new question.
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
        questions: [],
      };
    }

    const speaker = resolveSpeakerForSource(delta.source, delta.speaker);

    // Persist `page_delta` into the chat transcript (and notify live observers).
    const pageDeltaEvent: PageDeltaEvent = {
      kind: 'page_delta',
      id: crypto.randomUUID(),
      source: delta.source,
      ...(speaker ? { speaker } : {}),
      tabId: delta.tabId,
      url: sanitizePageUrlForPrompt(delta.url),
      ...(delta.title ? { title: delta.title.slice(0, 200) } : {}),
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
      });

      const nextLines: SpeechContextLine[] = [
        ...priorLines.slice(-5),
        { source: speechSource, speaker: resolvedSpeaker, text: delta.text.slice(0, 1000) },
      ];
      this.recentSpeechByWatch.set(watchId, nextLines);

      this.enqueueAnswerTurn(watchId, watch.chat_id, prompt, {
        suppressIfSentinel: PAGE_WATCH_NO_QUESTION_SENTINEL,
        incrementQuestionOnReply: true,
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
        questions: [],
      };
    }

    // Deduplicate against seen questions (exact sha256 in SQLite + in-memory fuzzy token overlap).
    const accepted: ExtractedPageQuestion[] = [];
    let deduplicatedCount = 0;
    const seenTokenSets = this.seenTokenSetsByWatch.get(watchId) ?? [];

    for (const q of extracted) {
      const fp = questionFingerprint(q.text);
      const alreadyInDb = this.opts.db
        .prepare('SELECT 1 AS ok FROM page_watch_seen_questions WHERE watch_id = ? AND fingerprint = ?')
        .get(watchId, fp) as { ok: number } | undefined;
      if (alreadyInDb || isNearDuplicateQuestion(q.text, seenTokenSets)) {
        deduplicatedCount++;
        continue;
      }
      this.opts.db
        .prepare(
          `INSERT OR IGNORE INTO page_watch_seen_questions (watch_id, fingerprint, question_id, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(watchId, fp, q.id, now);
      seenTokenSets.push(questionTokens(q.text));
      accepted.push(q);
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
      questions: accepted,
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
    turnOpts: { suppressIfSentinel?: string; incrementQuestionOnReply?: boolean } = {},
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
}

function summaryOf(row: PageWatchRow): PageWatchSessionSummary {
  return {
    id: row.id,
    chatId: row.chat_id,
    workspaceId: row.workspace_id,
    preset: row.preset,
    status: row.status,
    tabId: row.tab_id,
    createdAt: row.created_at,
    lastDeltaAt: row.last_delta_at,
    stoppedAt: row.stopped_at,
    deltaCount: row.delta_count,
    questionCount: row.question_count,
  };
}
