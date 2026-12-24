# Attachments and document workspaces

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Prompt attachments (PA-136)

The composer's "+" takes any file. An image (JPEG, PNG, GIF, WebP) still rides **inline**,
exactly as before: base64 inside the prompt, downscaled in the browser, an SDK image block for
`claude` and an `image_url` part for a Pocket Agent. Only the first image per message goes
inline. Everything else, and any further image, is a **file**, and a file never travels inside
a frame. It is uploaded on its own the moment it is attached, as raw bytes, to
`POST /api/attachments?name=…` (20 MB, at most 5 per message, `LIMITS.maxAttachmentBytes`/
`maxAttachmentsPerPrompt`). The answer is an opaque `att_…` id, and the prompt carries only
that id: `PromptMessage.attachments` over the WebSocket (`PROTOCOL_VERSION` 17), or
`attachments` on the planner's message and queue requests. Picker, paste and drag-and-drop
all go through `PromptBox.attachAll`. The rules are pure functions in
`agent/file-attachment.ts`.

**Staged first, landed only on send** (`attachments/index.ts`). An upload streams into
`<dataDir>/attachment-staging/` (0600). Nothing touches a working tree until the prompt
naming it is handled, so a chip the user removes or a tab that closes leaves nothing in
anybody's repository. Staging is in memory, emptied at boot, and an unsent upload is swept
after an hour. That TTL is not the no-decay rule bending: an unsent upload is nobody's
decision. An id is single-use and bound to the principal that uploaded it (`session`, or
`hub:<id>`), and `take` claims every id of a prompt or none. An unknown or expired id
refuses the whole prompt with a visible error; a prompt never goes out with a file silently
missing. The upload route owns its body parsing in its own plugin scope, like webhook
delivery, but the reason is the mirror image: that one buffers for an HMAC, this one
*streams*, so 20 MB never sits in memory and an oversized body is cut off at the cap. Fastify
enforces `bodyLimit` only for buffered parsers, so the cap is counted while streaming. Sibling
routes keep the 1 MiB JSON limit, which a test proves. Through a Hub it is an ordinary
`/h/<id>/api/**` request; the Hub's proxy streams bodies and adds no limit. A reverse proxy in
front may have its own (`client_max_body_size` in nginx).

**Where a file lands, and the rules it lands by:**
- **Coding agents** land in `<cwd>/.pocketagent/attachments/`, next to the images that were
  always there. The first landing also writes `.pocketagent/.gitignore` (`*`), which keeps
  attachments out of `git status` without editing `.git/info/exclude`. That works the same
  in a linked worktree, where `.git` is a file. `ws/index.ts` appends one
  `[Attached file saved to: <rel path>]` line per file, **above** `promptQueue.submit`, so a
  queued prompt (persisted as text) keeps its paths and the queue needed no change. Non-images
  get only the note, for every backend, claude included: Claude Code's `Read` handles PDF and
  Markdown, and anything else is the agent's own tools' business. The web reducer reads the
  notes back into chips (`userPromptView`, `parseAttachedFileNotes`), so a live turn, a queued
  re-send and a transcript replayed from the agent's own JSONL render the same.
- **Pocket Agents** land in `<planner workspace>/artifacts/uploads/`, so PA-128's Artifacts
  panel lists, downloads and deletes them with no extra work, and each chip links to that
  download. The trade-off is that writes under `artifacts/` are approval-exempt, so the agent
  may change an upload without asking. `user_prompt.attachments` records metadata only
  (`PromptAttachment`: name, path, size, type), never bytes, and `content` stays what was
  typed. `plannerAttachmentNote` builds the model's path note from that metadata every time
  the context is assembled, with a hint to use `read_file` for text and a command for
  PDF/xlsx/docx. A queued message's files are landed **at queue time**, into
  `planner_prompt_queue.attachments_json`, because a staging id would not survive the restart
  a queued message must. `assertCanAcceptFiles` runs the chat's preconditions *before*
  anything lands, so a refused message writes nothing.
- **Names** are the browser's only input, and `sanitizeAttachmentName` reduces one to a
  basename:
  - both separators are split, NFC applied, and controls, bidi and zero-width characters
    stripped;
  - leading dots go, so no `.env`, `.` or `..`;
  - the name is capped at 120 bytes, keeping a plausible extension;
  - `uniqueAttachmentName` then adds `_YYYYMMDD-HHmmss_xxxx`.
- **Writes are exclusive and never follow a symlink.** Each directory segment below the root
  is `lstat`ed and refused if it is a link (PA-55's `.claude` rule), the result is realpath'd
  and must still be inside the realpath'd root, and the file goes in by `link`,
  `COPYFILE_EXCL` or `O_EXCL|O_NOFOLLOW`, retried under a fresh suffix on `EEXIST`. Nothing
  existing is ever overwritten, even under a race. A landing that fails rolls back what it
  landed and releases the rest to staging, so the retry the error invites still works. The
  image path now goes through the same rules, and its failure is a visible error rather than
  the `warn` that used to send the image with its path note missing.

Also fixed here: the planner's message and queue routes now carry
`bodyLimit: LIMITS.maxMessageBytes`. An inline image is up to ~4.5 MB of base64 after the
browser's downscale, and the server's 1 MiB default had answered 413 to any planner image over
~750 KB, which in practice was every phone photo.

Known limitations left by PA-136 — text extraction, inlining, a per-model PDF flag, Telegram
files, MCP attachments, cleanup — are PA-137, below.

### Reading attachments, Telegram files, MCP uploads and retention (PA-137, PA-139)

PA-136 told an agent where a file was and nothing more, and for a Pocket Agent that was a dead
end: `read_file` refuses binaries, `bash` is approval-gated, and the image has neither
`pdftotext` nor `openpyxl`, so a PDF, docx or xlsx could not be read at all. PA-137 closed that in
four phases, and PA-139 removed arbitrary information-dropping caps in favour of abuse-only bounds,
streaming partial extracts, per-sheet CSVs, structured Office/PDF extraction, and Office sidecars
for `claude`.

**Every file is judged once, when it lands** (`attachments/extract.ts`,
`enrichLandedAttachments`), and the verdict is recorded on its `PromptAttachment`, so the per-turn
path reads metadata rather than bytes. A text type (by name or declared type, `TEXT_EXTENSIONS`)
whose first 64 KB decode as UTF-8 with no NUL is `text: true`. A PDF, docx, xlsx or pptx — the name
or type proposes the kind, and the file's own magic (`%PDF-`, a zip's `PK\3\4`) must agree — has
its text extracted into `<landed name>.txt` beside it (`extractedPath`, `extractedChars`,
`truncated`, `truncatedReason`, `stoppedAt`) plus any additional sidecars in `extractedFiles`
(`[{ path, kind, label }]`, e.g. one `<landed name>.<Sheet>.csv` per worksheet), all opened via
`openExclusiveAttachment` so nothing is ever overwritten. A failure (`extractError`) is a note,
never a refused prompt: the file has already landed where the agent is told it is. A document with
no text layer says it is probably a scan; OCR is out of scope.

**The libraries, and why these** (the reporter asked for research on the ticket). What other
agents do: Claude Code's `Read` reads a PDF natively, with layout, and both Claude Code and Codex
otherwise reach for Python (`pdfplumber`/`pypdf`, `openpyxl`, `python-docx`) or Microsoft's
MarkItDown through a shell — none of which this image ships, and all of which would be a shell
call behind the approval gate. So the parse is in-process JS with no native addon and no system
package: **`unpdf`** (Mozilla's pdf.js, serverless build; the maintained successor to
`pdf-parse`, and the same engine Firefox uses on hostile PDFs every day), **`mammoth`** for docx
(`convertToHtml` lowered to Markdown through a small emit-only allowlist of headings, lists,
tables, safe links and footnotes, plus direct regex reads of `word/header*.xml`,
`word/footer*.xml`, `word/comments.xml` and `<w:ins>`/`<w:del>` tracked changes), and **`fflate`**
with hand-rolled regex readers over OOXML: for xlsx, one RFC 4180 CSV per sheet preserving row
positions plus a `.txt` overview with `xl/styles.xml` number formatting (ISO dates/times,
percentages, currencies, `date1904`), `<f>` formulas, `[hidden]` sheet markers, `<mergeCell>`
ranges and `xl/comments*.xml` / `threadedComment*.xml`; for pptx, slides ordered by
`ppt/presentation.xml` `<p:sldIdLst>`, `show="0"` `[hidden]` markers, `<a:tbl>` tables, chart
titles/series (`ppt/charts/chart*.xml`) and speaker notes (`ppt/notesSlides/notesSlide*.xml`). For
PDFs, `extractPdf` inserts spaces at intra-line horizontal gaps (`dx > 0.25 * em`), reads
`getMetadata()` (`Title`, `Author`) and `page.getAnnotations()` (form widget values and text
annotations), and notes when a subset of pages had no text layer. Not SheetJS: the `xlsx` on npm
is frozen at 0.18.5 with a prototype-pollution CVE (fixed only in releases published off-npm), and
ExcelJS is a heavyweight read-write library for a read-only job. About 4.5 MB of JS in the image,
no native code.

**The parse runs in a child process, not the `worker_thread` the ticket proposed**, and that is
the load-bearing decision. `resourceLimits` caps only the V8 heap, and every one of these parsers
decompresses into typed arrays, which live outside it: a test inflated 200 MB inside a worker
capped at 16 MB of heap, and a PDF flate bomb would have grown the *server's* RSS the same way.
`extractDocumentText` forks `extract-worker.ts` (one job per process, an empty environment, no
stdin, output discarded, `--max-old-space-size`), samples the child's RSS every 50 ms
(`/proc/<pid>/status` on Linux, argv-only `ps` elsewhere) and kills it past
`EXTRACT_MAX_RSS_MB` (768 MB), and bounds wall-clock time at `EXTRACT_TIMEOUT_MS` (60 s). The child
flushes output in `{ type: 'chunk' }` IPC messages after each page, sheet or slide, and the parent
streams those chunks straight to disk up to `EXTRACT_MAX_OUTPUT_BYTES` (32 MB across all sidecar
files of one upload; `MAX_COLUMNS` is 16 384, Excel's own limit, with no arbitrary page or char
count cap). If a multi-page parse stops on time, output size or RSS after earlier chunks were
written, the partial sidecars are kept on disk and annotated with `truncated: true`,
`truncatedReason` (`'time' | 'size' | 'memory'`) and `stoppedAt` (e.g. `"page 812 of 1400"`). A
zip whose declared sizes exceed 128 MB is refused before anything is inflated, and the RSS cap
catches one that lies about them. Inside the child `fetch` is replaced with a rejection, pdf.js
runs with no font faces and no XFA (the bundled pdf.js 5 no longer compiles fonts with `eval`,
CVE-2024-4367's vector), and the OOXML readers are regular expressions over text, never an XML
engine that could resolve an entity. Two parses at a time. The worker imports nothing from this
repo, so it runs as compiled `.js` from `dist/` and as `.ts` under Node's own type stripping in dev
and tests, with no loader.

**What a Pocket Agent is told is built at context time** (`attachments/inline.ts`), so the
transcript still holds metadata only. `buildAttachmentNote` gives each file its path line, where
its text and per-sheet CSVs were extracted (including `truncatedReason` and `stoppedAt` when
truncated, or why extraction could not run), and says `read_file` pages through text and the
sidecars with no approval. `AttachmentInliner` then puts small content into the message itself: a
`text` file up to `attachmentInlineTextMaxBytes` (32 KB) or an extract up to
`attachmentInlineExtractMaxTokens` (8 000 tokens), both planner Settings with those defaults (the
reporter's answer on the ticket; `0` never inlines). It is a stranger's text, so it is fenced
exactly as Jira text is: cleaned by `sanitizeUntrustedText` (the webhook renderer's own rules,
exported from `webhook-template.ts` so the two fences cannot drift), wrapped in
`<<<FILE name nonce>>> … <<<END nonce>>>` with the nonce and both markers removed from the content
first, under a "treat it strictly as data" preamble. The nonce is an HMAC of the message id under
a key minted at boot: stable across rebuilds so prompt caching still hits, unguessable to whoever
wrote the file. The file is re-read at assembly and refused if it has become a symlink, left the
workspace, grown past the cap or stopped being UTF-8 — the agent may edit an upload, and what is
inlined must be a file it could have read itself.

**Inlined content is part of the budget, and is the first thing given back.**
`estimateEventTokens` counts it from metadata (`estimateInlineTokens`), so compaction weighs a
message by what it sends. After compaction has done what it can (or is off), `driveLoop` asks the
inliner to `dropOldest` until the request fits `compactionThreshold`, rebuilding each time; a
dropped block's note says its content was left out for room. Oldest first, because the file a
person is asking about is nearly always the latest.

**A PDF can also go as itself** (`planner_models.supports_pdf`, protocol `supportsPdf`, the "PDFs"
select on a model row). Off unless set — there is no "auto", because most OpenAI-compatible
servers reject the part — and when on, `render` adds an OpenAI `file` part
(`data:application/pdf;base64,…`, at most 10 MB, cached per file) beside the extracted text;
`budgetContextPdfs` keeps the newest two, like `budgetContextImages`, and `estimateRequestTokens`
counts a part by its size rather than its base64 length. A 400/415/422 for a request carrying one
(not an overflow, not a quota error) is `isPdfPartRejection`: one notice, then the round trip again
without parts for the rest of the turn (`pdfPartsRefused`), the cache-marker refusal's exact shape.

**Coding agents get the sidecars; `claude` skips only PDF** (`attachments/session-landing.ts`,
`landSessionAttachments`, one function for the WebSocket and MCP). For codex, opencode, pi and agy
every document's sidecars (`.txt` and any per-sheet `.csv` files in `extractedFiles`) land beside
it and the prompt gains `[Extracted text saved to: …]` lines under the file's note (with
`truncatedReason`/`stoppedAt` when partial); `parseAttachedFileNotes` absorbs all consecutive
`[Extracted text saved to: …]` lines with their file and makes no chip of them.
`usesClaudeTranscripts` agents (claude and every custom provider) pass `skipKinds: ['pdf']`
(PA-139): Claude Code's `Read` reads PDFs natively, but cannot read binary `.docx`, `.xlsx` or
`.pptx` without shelling out to Python, so Office uploads now get their `.txt` and `.csv` sidecars
for `claude` too. Nothing is inlined for any coding agent. The WebSocket `prompt` case is async
(extraction), so it runs in a per-connection chain that keeps a tab's prompts in order.

Landing takes as long as extraction, which reopens the window PA-136 closed with
`assertCanAcceptFiles`: the message route re-checks `isBusy` after landing and, if another turn
started meanwhile, removes what it landed (`removeAttachments`) before answering 409, so a refused
message still leaves nothing behind.

**Telegram documents and photos** (`telegram/bridge.ts` `receiveMedia`, `client.ts`
`getFile`/`downloadFile`). `handleUpdate` no longer ignores a message without text. The pairing
check comes first, so an unpaired chat downloads nothing. A document is checked against
`MAX_ATTACHMENT_BYTES` by its declared size, then streamed into `AttachmentStaging` under the
bot's own principal (`telegram:<botId>`) and landed through `landAttachments` — so extraction and
inlining follow with no Telegram-specific code. The first photo becomes the message's inline
`PromptImage` (`pickPhotoSize`: the largest size within 2000 px and `MAX_IMAGE_BYTES`, Telegram
photos being JPEG); any further photo is a file, as on the web. The caption is the prompt. An
album — several updates sharing a `media_group_id`, with no marker on the last — is coalesced
(the reporter's choice) by a 1.5 s timer each part restarts, and becomes one message. A busy chat
queues it, as text. The download URL carries the bot token, so `downloadFile` throws only fixed
sentences (a fetch error's own message can echo the URL), and nothing logs a URL. The pairing's
`skip_tool_approvals` is untouched; an attachment pre-approves nothing.

**MCP uploads** (reporter's choice (A)). `upload_attachment` — the first tool offered in two
scopes (`McpToolDefinition.alsoScopes`, checked by `toolAllowed` both when the catalog is built and
on every call) — takes `{ name, mediaType?, dataBase64 }` up to `MAX_MCP_ATTACHMENT_BYTES` (5 MB,
because it rides inside JSON-RPC; the `/mcp` routes carry `bodyLimit: LIMITS.maxMessageBytes`) and
stages it under `mcp:<id>`, exactly `attachmentPrincipal`'s value, so one token can never claim
another's id. `start_session`, `send_prompt`, `run_coding_task`, `send_pocket_message` and
`run_pocket_task` take `attachments: string[]`. A coding session's ids are claimed before anything
is created (an expired or foreign id starts nothing) and landed into the cwd it will run in, and
removed if the session then fails to start. The call is logged with size and type, never the name
or the bytes, and the catalog still has no approval, argv or `force` field.

**Cleanup** (Phase 4, retention off by default). Cancelling a queued Pocket Agent message deletes
the files it landed (and all of their sidecars in `extractedPath` and `extractedFiles`), as do
`/clear` and deleting the chat for messages still queued — they will never be sent.
`removeLandedAttachments` only ever deletes a regular file directly inside
`.pocketagent/attachments/` or `artifacts/uploads/`, reached through no symlink.
`attachmentRetentionDays` (general Settings, `0` = never, the default by the reporter's answer:
a file may be the very input a chat still needs) drives `AttachmentRetentionService`, a sweep a
minute after boot and every six hours. It visits `.pocketagent/attachments/` under every root in
`attachment_roots` (recorded at landing, because session rows are pruned) and every session cwd,
plus each Pocket Agent's `artifacts/uploads/`; skips a directory that is not exactly where it
claims to be; deletes only regular files older than the limit; keeps any file or sidecar a queued
prompt still names (matched by its unique landed basename, from `session_prompt_queue` text and
`planner_prompt_queue.attachments_json`, including `extractedFiles`); and logs counts only.

Known limitations: legacy binary `.doc`/`.xls`/`.ppt` are not read; scanned PDF pages without a
text layer have no text (and are noted as such); and sidecars are written once at landing, so an
agent that edits the original does not update them.

## Invariants

- **The browser never chooses where a file lands, and a landing never overwrites or follows a
  link** (PA-136). An attachment is named by the browser and placed by the server: a
  sanitised basename plus a unique suffix, under `.pocketagent/attachments/` (coding agents)
  or `artifacts/uploads/` (Pocket Agents), written exclusive-create through `lstat`-checked,
  realpath-contained directories. No request field is a path. An upload lands only when the
  prompt naming it is handled, and a prompt whose attachment cannot be claimed is refused
  visibly rather than sent without it. Asserted in `apps/server/tests/attachments.test.ts` and
  `attachments-route.test.ts`.
- **An attached document is parsed as hostile input, in a process that can be killed, and what it
  says reaches a model only as fenced data** (PA-137, PA-139). Extraction runs in a child process
  with an empty environment, a 60 s timeout, a 768 MB RSS cap the parent enforces (not
  `resourceLimits`, which does not bound the typed arrays every decompressor uses — measured), a
  128 MB unzipped-size bomb check, a 32 MB total output-bytes cap streamed in chunks to
  exclusive-create files on disk (keeping partial extracts with `truncatedReason` and `stoppedAt`),
  regex-only OOXML readers, an emit-only HTML-to-Markdown allowlist for docx, no network and no
  `eval`; its failure is a note on the attachment and never fails a prompt or a turn. Inlined
  content goes through the same `sanitizeUntrustedText` and unclosable nonce fence as Jira text,
  is re-read through no symlink and inside the workspace, and is the first thing dropped when a
  request would not fit. Like Jira's fence, it lowers the hit rate and is not a boundary: the
  approval gate is, and an attachment pre-approves nothing on any channel. An MCP or Telegram upload
  is staged under its own principal and claimable by nobody else. Asserted in
  `attachments-extract.test.ts`, `attachments-pa137.test.ts`, `telegram-media.test.ts` and
  `mcp-server.test.ts`.
- **A workbook is inspected and patched in a sandboxed child process, and `sheet_edit` splices only
  the XML spans it touches into a new file** (PA-140). All five spreadsheet tools (`sheet_info`,
  `sheet_read`, `sheet_find`, `sheet_check`, `sheet_edit`) run in `sheets/sheet-worker.ts` under
  `sheets/runner.ts` with the same sandbox posture as `attachments/extract.ts`: empty environment
  (`env: {}`), no network (`fetch` disabled), 60 s timeout, 768 MB RSS cap enforced by the parent,
  128 MB declared-size zip-bomb pre-check (`sheets/xlsx-shared.ts`), and an explicit refusal of any
  XML entry containing `<!DOCTYPE` or `<!ENTITY`. `sheet_edit` never parses and re-serializes XML
  and never overwrites the input workbook: `outputPath` must not exist and is written via an
  exclusive-create `.tmp` + `fs.link` + `unlink` so a concurrent creation still fails `EEXIST`;
  touched worksheets, `workbook.xml`, `styles.xml` and `tables/table*.xml` are patched by
  byte/character offset spans from `scanXmlTags` / `findElements` (spliced right-to-left so
  untouched XML spans, namespaces and `mc:Ignorable` attributes stay byte-identical), while every
  untouched zip entry (`vbaProject.bin`, `charts/*`, `pivotTables/*`, `drawings/*`,
  `sharedStrings.xml`, …) is copied through as its original `Uint8Array`. Edited strings use
  `t="inlineStr"` so `sharedStrings.xml` is never re-indexed; a touched shared-formula group
  (`t="shared"`) is expanded into standalone `<f>` elements before patching; array formulas
  (`t="array"`, `cm=`) and row/column insertions or deletions are refused; and pre-approval
  validation (`prepareSheetEditApproval`) runs before `gateToolCall` so a bad edit returns
  `tool_result` (`isError: true`) directly to the model while a valid edit attaches a cell-level
  `_diff` (`Summary!B7: =SUM(B2:B6) → =SUM(B2:B8)`) rendered by `diffFromToolInput` on the web and
  inside `<pre>` in Telegram (and stripped before re-sending history to the LLM). When headless
  LibreOffice (`soffice`/`libreoffice`, reported in `HostCapabilities.executables` as
  `'libreoffice'`) is installed, `sheet_check` and `sheet_edit` recalculate a scratch copy with an
  isolated `-env:UserInstallation=file://…` profile and `sheet_edit` back-patches only `<v>` caches
  into the patched XML. Asserted in `apps/server/tests/sheet-tools.test.ts` and
  `apps/web/src/agent/diff.test.ts`.
- **A document workspace keeps its derived index, structural search chunks, and content-addressed
  version store inside `<dataDir>/doc-workspaces/<id>/`, unreachable by file tools, and every
  mutating path records exactly one version with optimistic concurrency** (PA-142, PA-143, PA-144).
  Derived sidecars (`derived/<sha256>/`) and version blobs (`versions/<sha256>`) live under
  `POCKETAGENT_DATA_DIR` so a user's folder is never polluted with `.pocketagent` metadata, and
  `DocWorkspaceService.isInternalStorePath` blocks `isWithinTrustedRoot` (`planner/tools.ts`) from
  trusting `<dataDir>/doc-workspaces` even if an operator points a workspace at a parent directory —
  an agent's file tools cannot read, overwrite or delete their own undo history (`bash` remains gated
  separately). Before any mutation to a workspace file (`write_file`, `edit_file`, `sheet_edit`, panel
  upload replacing an existing file, rename/move, or delete-to-trash), the pre-change content is
  snapshotted into `versions/<sha256>` and a single `doc_file_versions` row is recorded (an external
  edit detected by `ensureFileFresh` is recorded as `actor = 'external'` before the new change, and
  internal writes pass `suppressExternalVersion: true` so one mutation never double-records).
  `read_file`, `sheet_read`, `sheet_info` and `search_documents` return `version=<sha256>` and record
  per-chat last-read versions (`doc_chat_file_reads`); mutating tools accept `baseVersion` (falling
  back to the chat's last-read version when omitted) and refuse stale writes with `"<relPath> changed
  since you read it (changed by: <actor>, <HH:MM>); re-read it first"`. Deleting a file writes a
  tombstone version (`tombstone = 1`, `sha256 = prev_sha256`) restorable from the Workspace panel's
  Trash view; `undoTurn` (`POST /api/planner/chats/:id/turns/:turnId/undo` and Telegram `/undo`)
  restores every file a turn touched to its pre-turn state as new undoable version rows while skipping
  files modified after the turn unless `confirm: true`; and `pruneVersions` keeps all versions for 30
  days, thins older non-latest versions to 1/day/file, enforces a 512 MB per-workspace blob budget,
  and never prunes a version referenced by a chat's latest undoable turn.
  **Phase 3 (`doc-workspaces/chunker.ts`, PA-144)** splits derived text into structural chunks stored
  in `doc_chunks` + external-content FTS5 `doc_chunks_fts` (PDF by page `p.12` with long pages split;
  DOCX by heading section `§3.2 Pricing`; PPTX by slide `slide 7` including speaker notes; Markdown/text
  by heading or ~800 tokens; `.xlsx` one chunk per sheet `Summary!A1:F40` holding header row, sample
  rows, used range, defined names, and table names/columns while leaving exact cell/formula lookups to
  `sheet_find`) and content-addressed `doc_chunk_embeddings` keyed by `(sha256, ordinal,
  embedding_model)`. Per-workspace indexing is controlled by `doc_workspaces.index_enabled` (`0` =
  `'off'`, `1` = `'keyword'` default for new workspaces, `2` = `'embeddings'`); nothing is sent to the
  global embedding endpoint (`embeddingBaseUrl` / `embeddingModelId`) unless `indexMode ===
  'embeddings'`, and enabling embeddings in the Workspace panel displays a disclosure naming the
  endpoint and model. Unchanged files (`sha256` match) are never re-chunked or re-embedded, renames
  reuse chunks and embeddings by `sha256`, editing a file re-indexes only that file, and changing
  `embeddingModelId` re-embeds in the background while never comparing vectors across models.
  `search_documents(query, path?, kind?, limit?)` (`readOnly: true`, in `PARALLEL_SAFE_TOOLS`, distinct
  from exact/regex `grep_files` as pinned in `planner-tools.test.ts`) reuses PA-29's hybrid ranking
  (`buildFtsMatchQuery` + `normalizeBm25` + `cosineSimilarity` + `PlannerLlmClient.embed()`), degrades
  to keyword-only when the embedding endpoint is slow or unreachable without blocking turns or uploads,
  sanitizes location labels (`sanitizeLocationLabel`) so locations never carry raw document text, and
  fences snippets in `sanitizeUntrustedText` (`<<<FILE search_documents <nonce>>>>`). On `stone-dev01`,
  hybrid search (FTS5 `bm25` + 384-dim brute-force cosine over `Float32Array` BLOB views with deferred
  `content` lookup) over 5,000 chunks completes in **~44 ms** (well under the 300 ms budget, so
  `sqlite-vec` is not needed). Asserted in `apps/server/tests/doc-workspaces.test.ts` and
  `apps/server/tests/planner-tools.test.ts`.
  **Phase 4 (`docs/docx-engine.ts`, `docs/artifacts.ts`, PA-145)** retargets in-place spreadsheet editing (`sheet_edit`), introduces Word document inspection and editing (`doc_read`, `doc_edit`), and adds new artifact creation and export tools (`create_sheet`, `create_doc`, `export_pdf`). In workspace mode, `sheet_edit` edits in place by default (`outputPath` defaults to source with `allowOverwrite: true`), requires `baseVersion`, warns on Office lock files (`~$book.xlsx`, `.~lock.book.xlsx#`) in both the tool result and approval card without refusing, and is undone by `undoTurn`. `doc_read(path, section?)` (`readOnly: true`, in `PARALLEL_SAFE_TOOLS`) parses paragraphs with stable IDs (`p1`, `p2`), headings, tables (`t1.r1.c1`), comments, and existing tracked changes. `doc_edit(path, edits[], mode: tracked | direct, baseVersion)` patches `word/document.xml` runs by byte offset, keeps run formatting (styles) of edited text, preserves all untouched zip entries byte-identical, and defaults to `mode: 'tracked'` (author: `"Pocket Agent (<agent name>)"`, `w:ins`/`w:del`, and `w:comment`) so reviewers accept or reject each change in Word; approval cards render redline diffs (insertions underlined, deletions struck). `create_sheet(path, sheets)` writes a new `.xlsx` and recalculates formulas via headless LibreOffice (`sheet_check`) when present; `create_doc(path, markdown, template?)` converts Markdown into `.docx` reusing styles from an optional template `.docx`; and `export_pdf(source, output)` converts `.docx`, `.xlsx`, or `.pptx` to PDF via headless LibreOffice (argv-only, isolated profile, timeout). Outputs default to `outputs/` in the workspace, and creation is exclusive unless `overwrite: true` is passed with `baseVersion`. The Workspace panel and chat render "Changed files" chips linking to the compare view and docx preview (`DocRedlineView`). Asserted in `apps/server/tests/doc-workspaces-phase4.test.ts` and `apps/server/tests/planner-tools.test.ts`.
