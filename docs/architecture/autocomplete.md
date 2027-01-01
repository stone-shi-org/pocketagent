# Prompt history and autocomplete

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Prompt History & Inline Ghost-Text Autocomplete (PA-242, PA-243, PA-244, PA-245, PA-246, PA-247)

Human-submitted prompts typed in `PromptBox` (coding sessions and Pocket Agent chats) are persisted
on the server in SQLite (`prompt_history` table in `apps/server/src/db/index.ts`, managed by
`apps/server/src/prompt-history/store.ts` and `apps/server/src/routes/prompt-history.ts`), replacing
PA-119's `localStorage` store so Up-arrow recall, the recent-prompts picker, and inline ghost-text
completion stay in sync across devices:

- **Privacy & persistence:** Prompt text is now persisted in SQLite (`prompt_history`: `scope`,
  `text`, `created_at`, `last_used_at`, `use_count`, unique on `(scope, text)` with a 500-entry
  per-scope recency cap). Prompt text, drafts, and completions are **never logged** — server audit
  and debug lines carry scope and counts only. Operators can inspect scope counts and clear one
  scope or all saved history from **Settings → Prompt History** (`Clear prompt history` →
  `DELETE /api/prompt-history?scope=all` or `?scope=...`), and individual entries can be deleted
  directly from `PromptBox`'s recent-prompts picker (`DELETE /api/prompt-history/:id`).
- **Human-only writes & auth boundary:** Only prompts a human submits through `PromptBox` enter
  `prompt_history` (fire-and-forget `POST /api/prompt-history`, so a failure never blocks sending).
  Cron jobs, webhooks, MCP tools, Telegram, Page Watch, queued re-sends, and subagent instructions
  never write to it. The routes accept browser cookie sessions and bound Hub credentials (`pah_`
  via `/h/<id>/api/prompt-history*`, so history stays on the machine where the project lives), and
  explicitly refuse MCP tokens (`pam_`), in-process `mcpPrincipal` calls, Page Watch (`pax_`)
  tokens, and `isAllowedProvisionRoute`; there is no `/mcp` tool for prompt history.
- **Server-side scope validation:** Scopes are always derived and validated server-side from
  `scope` (`planner` or `code:<projectPath>`), `sessionId`, `chatId`, or `projectPath` — never a
  free-form key. Coding project paths are canonicalized against `WorkspaceRegistry` and linked
  worktrees roll up to the main checkout (`treeRootOf` + `findWorktreeRoot` + `findMainRepoCwd`),
  while paths outside configured roots or symlink escapes are refused.
- **One-time migration & offline fallback:** On first load per `(host, scope)`,
  `apps/web/src/agent/prompt-history.ts` uploads any legacy PA-119 `localStorage` entries once
  (oldest first, `ON CONFLICT DO NOTHING` so cross-device rows are never duplicated or clobbered),
  marks the scope migrated, and stops reading/writing `localStorage`. When the server is
  unreachable, the browser operates from an in-memory cache without marking the scope migrated.
- **Inline ghost-text completion & model-free prediction (`apps/web/src/agent/inline-completion.ts`,
  `frecency.ts`, `ngram.ts`, `vocabulary.ts`):** Runs purely in the browser with zero network calls
  while typing, emitting at most one ghost in strict priority order:
  1. **PA-239 follow-up suggestion (`source: 'suggestion'`):** Stays active while the typed text
     remains a case-insensitive prefix (suppressed while busy or once dismissed).
  2. **Whole history entry ranked by frecency (`source: 'history'`, `frecency.ts`):** Once ≥ 3
     non-blank characters are typed, prefix matches are scored with
     `log2(useCount + 1) * 0.5^(ageMs / 7d)` so frequently sent prompts outrank one-off recent
     prompts while stale entries decay; ties go to the most recent `lastUsedAt`. Multi-line entries
     display rest-of-current-line + `…` while accepting inserts the full entry.
  3. **Next-word n-gram predictor (`source: 'ngram'`, `ngram.ts`) & mid-word vocabulary completion
     (`source: 'vocabulary'`, `vocabulary.ts`):** When no whole history entry matches, a 2–3 word
     context n-gram table built from the scope's history on load (and rebuilt cheaply on each send,
     ~1–3 ms for 500 entries) predicts 1–3 next words whenever the top continuation clears both
     count (`≥ 2`) and share (`≥ 0.6`) confidence thresholds (otherwise shows nothing). Mid-word
     tokens (≥ 3 chars, excluding common lowercase English stopwords and `@` mentions) complete
     from an indexed prefix-bucketed vocabulary built once per session/project: project files and
     git branches (from `workspaceFiles` and one-shot `GET /api/prompt-history/vocabulary` via
     `apps/server/src/prompt-history/vocabulary.ts` + `prompt-vocabulary-cache.ts`), files and code
     symbols extracted from the current session's transcript tool calls, Jira issue keys, and slash
     command names (e.g. `fix the Prom` → `ptBox.tsx`).
  4. **English word completion (`source: 'dictionary'`, PA-254, `dictionary.ts`):** last of the local
     sources, so a file name, branch, history entry or confident phrase always wins. Finishes only
     the word being typed (3+ plain letters at a token boundary; paths, identifiers, `@` and `/`
     tokens are skipped) from a frequency-ordered English list (`dictionary/english-words.txt`, ~40k
     words plus programming terms, derived from `wordfreq`, CC BY-SA 4.0, see `NOTICE.md`) loaded as
     a separate lazy chunk the first time such a word is typed. Words the user typed at least twice in
     the scope's history rank ahead of the generic list. A typed word that is already a very common
     word is not extended, and the winner must clearly outrank the runner-up. Per-browser on/off in
     Settings → Prompt History (`word-completion-pref.ts`, default on). Own row in the PA-246 table.
  All sources share the same suppression rules (non-end caret, active selection, `isComposing`,
  open `/`/`@`/history picker, active voice recording/transcribing, disabled, or `Esc` dismissed)
  and accept controls: desktop `Tab` (only intercepted while a ghost is visible), `Ctrl/Alt+Right`
  (next word, fish-shell style), `Esc` (dismiss until text changes), and `Ctrl+Z` undo via
  `document.execCommand('insertText')`; coarse-pointer devices reuse PA-239's "Use" button labelled
  with the remainder.
- **Model-backed continuation (`POST /api/complete`, PA-244, PA-245):** Optional fourth priority
  layer (`source: 'model'`) driven by `autocompleteModelId` and `autocompleteRequestType`
  (`'auto' | 'completions' | 'chat'`, default `'auto'`, resetting to `'auto'` whenever
  `autocompleteModelId` changes; both stored per backend in **Settings → Providers and Models**
  beside "Title model", excluded from Hub templates, and refused from MCP principals via both
  `PATCH /api/planner/settings` (`403`) and `update_planner_settings` / `provision_request`).
  Validation refuses uncatalogued ids and subscription OAuth providers (`claude-oauth`,
  `codex-oauth`, `antigravity-oauth`, `gemini-oauth`) with `400`, and deleting the model row or its
  provider clears `autocompleteModelId` and resets `autocompleteRequestType` automatically. The
  settings card sits next to the model picker with a **Request type** selector (`Auto` /
  `Plain completion` / `Chat`), shows the effective mode and reason (`autocompleteEffectiveMode`,
  `autocompleteDetectionReason`, e.g. `"Using: Chat. This endpoint converts plain completions to
  chat."`), recommends non-reasoning models (such as OmniRoute's `ds/deepseek-flash-none`), warns
  against OmniRoute subscription routes (`agy/`, `antigravity/`, `cc/`, `claude/`, `gweb/`),
  discloses the provider's base URL and that drafts/recent prompt context are sent there, and
  displays the last measured latency (`autocompleteModelLatencyMs`, recorded from the model row's
  Test button or the warm-up/probe call). When `autocompleteModelId` is unset, `PromptBox` makes
  zero completion or warm-up requests. When configured, `apps/server/src/prompt-history/autocomplete.ts`
  and `apps/web/src/agent/prompt-autocomplete.ts` (`ModelCompletionController`) send a focus
  warm-up (`warmup: true`) and debounced (~300 ms typing pause) completion requests containing the
  scope's recent prompts, truncated last assistant reply, and typed text cut at the last whitespace
  boundary (keeping only answers that continue the partial word).
  - **`auto` (default):** Probes once with a short fixed plain-completion prompt (`"commit and "`,
    `max_tokens: 8`) on model selection and warm-up, caching the result per `(provider, base URL,
    model)` and invalidating when any of them changes. Switches to `/v1/chat/completions` when (1)
    `/v1/completions` fails with `404`/`405`/`501`/`400`/`422` (`unsupported_endpoint`), or answers 200 with a body that is not OpenAI-shaped, no `choices` (`unrecognized_response`, which the Settings card words as "base URL probably needs a `/v1` suffix": llama.cpp answers its own native `/completions` with `{ content }` when the base URL lacks `/v1`), (2)
    `usage.prompt_tokens` exceeds `3× expected + 8` (`rewritten_to_chat`, catching gateways like
    OmniRoute that return HTTP 200 after wrapping the prompt in a chat template), or (3) the reply
    opens like an assistant (`"I'm sorry"`, `"Sure"`, `"Here's"`, `"I can"`…, `assistant_reply`)
    as a fallback when usage is absent; during normal typing in plain mode, an assistant-style
    reply also flips the cached mode to chat and retries via `/v1/chat/completions`.
  - **`completions` (Plain completion):** Always calls `/v1/completions` (`max_tokens <= 8`,
    `temperature: 0`, `stop: ['\n', '\r']`, `cache_prompt: true` dropped on 400/422 rejection) with
    no probing and no fallback to chat.
  - **`chat` (Chat):** Always calls `/v1/chat/completions` with the continuation system prompt,
    `"Continue the \"Next user prompt:\" line directly"` user suffix, and `reasoning_effort: "none"`
    (dropped and remembered on a 400/422 rejection, the same way `cache_prompt` is on
    `/v1/completions`), with no probing and no llama.cpp prompt-cache benefit.
  Strictly at most one request is in flight per prompt box, keystrokes abort both browser
  `AbortController` and upstream server `fetch`, stale answers are discarded, model suggestions only
  fill an empty ghost (never replacing phase 1–2 ghosts), auth accepts only browser cookie sessions
  and bound Hub credentials (`pah_`; never `/mcp`, `pam_`, `pax_`, or `isAllowedProvisionRoute`),
  and slow/failing endpoints degrade silently with at most one log line per failure burst containing
  zero draft/context/completion text.
- **Autocomplete metrics & bounded event log (PA-246 / PA-308 / PA-313):** Async quality and latency instrumentation
  spanning `packages/protocol/src/autocomplete-metrics.ts`, `apps/server/src/prompt-history/metrics-store.ts`
  (`AutocompleteMetricsStore`), `apps/server/src/routes/autocomplete-metrics.ts`, and
  `apps/web/src/agent/autocomplete-metrics.ts` (`AutocompleteImpressionTracker` +
  `AutocompleteMetricsCollector`):
  - **Storage & retention:** Daily counters live in SQLite `autocomplete_metrics` keyed by
    `(day, surface, source, model_id, wire_mode, device, context_level)` (with `surface` added in
    PA-313 as `'prompt' | 'note'`, default `'prompt'`, via an idempotent transactional table rebuild
    in `openDatabase` preserving all existing rows under `'prompt'`; `model_id`/`wire_mode` stored
    as `''` inside the composite primary key so SQLite `ON CONFLICT DO UPDATE` never creates NULL-key
    duplicates, and `context_level` set to `'basic'` now so PA-247/PA-312 `'rich'` can be measured against
    this baseline), holding `shown`, `accepted_full`, `accepted_partial`, `accepted_chars`,
    `dismissed`, `typed_through`, `typed_through_chars`, `diverged`, server-side completion
    request outcome counts (`answered`, `empty`, `filtered`, `error`, `timeout`, `skipped`, plus
    `req_warmup` for warmup/auto-probe calls), a 10-bucket latency histogram (`<= 50..5000 ms` +
    `> 5000 ms`), and PA-308 server-only token counters (`prompt_tokens`, `completion_tokens`,
    `cache_read_tokens`, `cache_write_tokens`, `usage_requests`, all `INTEGER NOT NULL DEFAULT 0`).
    Bounded event rows live in `autocomplete_events` (ring buffer capped at 20,000 rows and 14 days,
    whichever is smaller), including `surface` (`'prompt' | 'note'`, default `'prompt'`) and PA-308
    nullable `INTEGER` columns `prompt_tokens`,
    `completion_tokens`, and `cache_read_tokens` for JSONL export. Metrics retain 90 days; both
    tables are pruned at boot and by `app.ts`'s existing periodic sweep.
  - **Server-side request stats & token usage (PA-246 / PA-308):** Non-warmup `POST /api/complete`
    calls record one server outcome (`answered`, `empty`, `filtered` for partial-word rule
    rejections, `error`, `timeout`, or `skipped` when unconfigured) plus latency and wire mode, and
    return a `requestId` (and `modelId`) so browser impression events correlate back to the request
    that produced them. Client-aborted keystroke cancellations never pollute error/empty counts (and
    have no upstream `usage` response, making reported token totals a lower bound for cloud APIs).
    Warmup (`warmup: true`) and deduplicated `auto`-mode probe calls record `outcome: 'warmup'`
    (`req_warmup` + token spend) while staying excluded from `requests.total`, `attempted`,
    `emptyOrErrorRate`, `shown`, and latency percentiles. `postCompletions` and `postChatCompletions`
    reuse `parseUsage` (`planner/llm-client.ts`, normalizing Anthropic-style cache fields into the
    inclusive `promptTokens` convention); `postGeminiGenerateContent` reuses
    `parseGeminiUsageMetadata` (`planner/gemini-common.ts`, rolling `thoughtsTokenCount` into
    `completionTokens`). Usage is recorded exclusively server-side (any client-supplied token fields
    on `POST /api/autocomplete/metrics` are stripped/ignored), includes `answered`, `empty`, and
    `filtered` outcomes, and sums both upstream calls when an `auto`-mode `assistant_reply` on
    `/v1/completions` retries via `/v1/chat/completions` (incrementing `usage_requests` per upstream
    call that returned a usage payload so `0` tokens is distinguishable from omitted `usage`).
    `answered` and `warmup` emit a correlated `autocomplete_events` row keyed by `request_id` only
    when upstream returned `usage`, without double-counting `autocomplete_metrics`.
    `GET /api/autocomplete/stats` computes optional per-row and `totals.estimatedCostUsd` via
    `roundTripCostUsd` (`planner/cost.ts`) using the per-model prices configured in
    **Settings → Models** (returning `null` when unpriced or when `usageRequests === 0` — never a
    fake `$0.00`). The Settings table renders a compact `Tokens (in / out)` column (`—` for local
    sources or `usageRequests === 0`, tooltip with cached input / cache-hit % / avg tokens per
    request / warmup count / optional est. cost) and a `Total` footer row summarizing `stats.totals`.
  - **Client collector & zero-keystroke-network invariant:** `AutocompleteImpressionTracker` counts
    `shown` only after ~300 ms dwell (or explicit accept/dismiss/typed-through) and emits one
    impression per distinct suggestion across matching keystrokes; tracks full accepts (`Tab`,
    empty-box `ArrowRight`, phone `Use`), partial accepts (`Ctrl/Alt+Right` with exact chars taken),
    `Esc` dismissals, `typed_through` matching chars, and `diverged` transitions.
    `AutocompleteMetricsCollector` buffers in a bounded queue (200 events) and flushes in one batch
    every ~30 s, on `visibilitychange` (hidden) / `pagehide` with `fetch(..., { keepalive: true })`,
    and before loading the Settings stats card — sending nothing when empty and dropping failed
    batches fire-and-forget so metrics never delay or affect typing.
  - **Routes, auth & opt-in text privacy:** `POST /api/autocomplete/metrics` (capped at 200 events
    and 64 KB), `GET /api/autocomplete/stats?days=7&surface=all|prompt|note`, `GET /api/autocomplete/events?since=&limit=&surface=all|prompt|note`
    (JSONL), `DELETE /api/autocomplete/events`, and `DELETE /api/autocomplete/metrics` share the exact
    same auth boundary as prompt history — browser cookie session or bound Hub credential (`pah_`,
    proxied normally at `/h/<hostId>/api/autocomplete/*`), refusing `pam_`/`phm_`/`pax_` tokens,
    in-process MCP principals (`403`), and `isAllowedProvisionRoute`, with no `/mcp` tool. Text is
    never stored by default (`typed_text` and `suggestion_text` are unconditionally nulled server-side
    even if a client sends them). The human-only setting `autocompleteLogText` (off by default,
    disclosed on the **Settings → Providers and Models** Autocomplete model card beside the 7-day
    table and Download/Clear buttons, refused from MCP principals in both `apps/server` and
    `apps/hub`) opts into writing `typed_text` and `suggestion_text` to SQLite only (never server
    logs); turning it off keeps older rows until cleared.
- **Rich autocomplete context (`autocompleteContextLevel`, PA-247):** Opt-in setting (`'basic'`
  default, `'rich'` opt-in) stored beside `autocompleteModelId` in SQLite settings, shown as a
  **Context** selector on the **Settings → Providers and Models** Autocomplete model card, omitted
  from Hub templates, and refused from MCP principals in both `apps/server` (`PATCH /api/planner/settings`
  `403`, `FORBIDDEN_AUTOCOMPLETE_KEYS`) and `apps/hub` (`FORBIDDEN_AUTOCOMPLETE_KEYS`). The server's
  stored setting is strictly authoritative on `POST /api/complete` (any client-sent `contextLevel`
  is ignored so a stale tab or crafted request can never opt into `'rich'` when the operator chose
  `'basic'`), and every `/api/complete` response (including focus warm-ups) echoes the authoritative
  `contextLevel` so open tabs on other devices immediately resync their client cache and PA-246
  metrics attribution. Local non-model sources stay pinned to `'basic'` so they never split into
  duplicate table rows. Live structured coding-session tails are cached per `(sessionId, lastSeq)`
  and Pocket Agent chat tails per `(chatId, lastActivityAt)` to avoid re-scanning transcripts across
  typing pauses.
  - **`basic` byte-identity:** When `'basic'`, `POST /api/complete` performs zero extra work and
    produces byte-identical `/v1/completions` and `/v1/chat/completions` JSON bodies to PA-244/PA-245
    (pinned by unit test).
  - **`rich` prompt order & budgets (`apps/server/src/prompt-history/rich-context.ts`):** Ordered
    strictly stable-first, changing-last so llama.cpp `cache_prompt: true` hits its KV cache across
    keystrokes: (1) **project words** (files & git branches from cached `collectProjectVocabulary`,
    plus Jira keys from branches, titles, history, and tail), (2) **top prompts** (recurring scope
    prompts `useCount >= 2` ranked by PA-243 frecency with 10-minute quantized clock for cache
    stability), (3) **recent prompts** (deduped against top prompts), (4) **conversation tail** (this
    chat's last 2 user prompts, file names touched in the last turn extracted strictly from
    `tool_use` inputs, and the last assistant reply), and (5) **typed text** (`Next user prompt:\n<cutPrompt>`).
    Per-section and hard total character budgets default to ~600 tokens (`2,400` chars) for local
    models (`contextWindow` unset or `<= 8,192`) and scale up (`4,000` / `6,000` chars) only when
    the `planner_models` row explicitly declares a larger `contextWindow`.
  - **Safety & exclusions:** Raw tool output (`tool_result`), shell commands, attachments, and
    note/selection context are **never** included (`stripUserPromptAttachmentsAndNotes` peels
    trailing attachment/image/note blocks to a fixed point). Untrusted text is sanitized with
    `sanitizeUntrustedText`, stripped of fence markers and active nonce, and the conversation tail
    is wrapped in a process-keyed HMAC-SHA256 nonce fence (`<<<CONVERSATION tail <nonce>>>>` ...
    `<<<END <nonce>>>>`) seeded by session/chat/scope so it is unguessable yet identical across
    keystrokes. The Settings card disclosure lists every `rich` field and provider base URL, and
    nothing from the context is ever logged.
- **Native Gemini prompt autocomplete (`wireMode: 'gemini'`, PA-253):** Models belonging to a
  `kind: 'gemini'` provider are eligible in the Autocomplete model picker (filtered to `chat`
  capability) and skip the `/completions` auto-probe, resolving directly to
  `autocompleteEffectiveMode: 'gemini'`. `PromptAutocompleteService` calls
  `POST <baseUrl>/v1beta/models/<model>:generateContent` with `x-goog-api-key`, `systemInstruction`,
  `temperature: 0`, `stopSequences: ['\n', '\r']`, and `thinkingConfig: { thinkingBudget: 0 }` by
  default in both `basic` and `rich` context levels, filtering out any `thought: true` response
  parts. If a model rejects `thinkingBudget: 0` (e.g. Gemini 3 Flash-Lite), it automatically falls
  back to `thinkingConfig: { thinkingLevel: 'minimal' }` (with larger `maxOutputTokens` headroom
  while still capping extracted suggestions at `MAX_COMPLETION_WORDS = 8`) and then omitting
  `thinkingConfig`, caching the working mode per `(provider, baseUrl, model)`. `AutocompleteModelSection`
  shows `Using: Gemini generateContent.`, disables the `Request type` selector, renders a concise
  Google AI Studio free-tier limits/terms disclosure, and displays `wireMode: 'gemini'` as `Gemini`
  in the 7-day metrics table and JSONL event log.
- **Native macOS, iOS/iPadOS & Android parity (`PA-460`):**
  - **Protocol device dimension (`packages/protocol/src/prompt-history.ts`):** Extended
    `AutocompleteDevice` from `'desktop' | 'phone'` to `'desktop' | 'tablet' | 'phone'` (SQLite
    `autocomplete_metrics` / `autocomplete_events` store `device TEXT NOT NULL` with no check
    constraint, requiring zero DB migration).
  - **Shared 5-layer native core engines (`apps/ios/Sources/PocketAgentCore/NativePromptAutocomplete{Engine,Controller}.swift`, `NativeAutocompleteMetrics.swift`; `apps/android/core/.../NativePromptAutocomplete{Engine,Controller}.kt`, `NativeAutocompleteMetrics.kt`):**
    Match web `inline-completion.ts` priority order and behavior across macOS, iPadOS, iOS, and
    Android without introducing new server routes: (1) empty-box / prefix `promptSuggestion`,
    (2) frecency-ranked cross-device scope history (`GET/POST/DELETE [/h/<hostId>]/api/prompt-history`,
    `code:<main-repo-root>` with `/.worktrees/` rollup or `planner`, seeding `↑`/`↓` recall;
    human-only writes via `launchPrompt == nil`), (3) project/session vocabulary
    (`GET [/h/<hostId>]/api/prompt-history/vocabulary` + transcript files/symbols/branches/Jira
    keys/slash commands, frozen while streaming so per-token updates never stall typing) and
    confidence-gated 1–3 word n-gram prediction, (4) optional bundled frequency-ordered English
    dictionary (`english-words.txt` + `NOTICE.md`, compiled once globally and lazy-loaded on first
    3+ plain-letter word, respecting the device-local **English Word Completion** toggle), and
    (5) debounced single-flight `POST [/h/<hostId>]/api/complete` + focus warm-up (`warmup: true`,
    30 s cooldown) strictly when `autocompleteModelId` is configured in `GET /api/planner/settings`
    and local layers return nothing, syncing authoritative server `contextLevel` (`basic` / `rich`).
    Batched async `POST [/h/<hostId>]/api/autocomplete/metrics` runs zero network work per
    keystroke.
  - **Native composer UI & privacy invariants:** Apple `SharedChat/` renders pixel-aligned inline
    ghost text via synchronized mirror `UITextView` (iOS/iPadOS) and `NSTextView` (macOS) while
    Android `ChatComposerBar.kt` uses `InlineGhostVisualTransformation` (all strictly suppressing
    ghost text and key interception while IME composition is active, caret is not collapsed at end,
    a `/`/`@`/history picker is open, voice recording/transcribing is active, or App Lock is engaged).
    Hardware keyboards support `Tab` (accept all), `Ctrl+→` / `Option|Alt+→` (accept next word),
    empty-box `→` (accept `promptSuggestion`), and `Esc` (dismiss); touch devices also show a
    compact inline completion bar/chip with tap-to-accept, swipe-right-to-accept, `+ Word`, and
    dismiss plus a searchable recent-prompts popover/sheet with per-entry `DELETE`. All prompt
    history, vocabulary, autocomplete settings, and metrics buffers live strictly in RAM and wipe
    immediately on App Lock, logout, server switch, active URL edit, and server delete.
