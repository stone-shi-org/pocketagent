# Pocket Agent and Telegram

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Pocket Agent (PA-6)

A second chat surface, in parallel to project chats: **Pocket Agent** (user-facing name;
internal code, tables, and routes are still `planner*` — a full identifier rename was judged
higher-risk than the user-visible-text rename actually requested, and out of scope) talks to a
user-configured OpenAI-compatible LLM endpoint (`apps/server/src/planner/llm-client.ts`) and
calls tools that treat *existing* PocketAgent sessions as sub-agents, rather than owning a
parallel notion of "workspace" or "session" for them. The home screen's **"Pocket Agents"**
section (`components/PocketAgentsSection.tsx`) sits parallel to "Projects": one row per agent
(a planner workspace), its chats nested underneath — read/navigate only, the same split
"Projects" itself draws between browsing chats and managing folders; adding, renaming, or
removing an agent lives on the settings page instead.

**Two registries, not one.** `PlannerWorkspaceRegistry` (`planner/workspaces.ts`) is
deliberately separate from `WorkspaceRegistry`: a project workspace is one of the user's real
code repositories, read-only from this server's point of view; a planner workspace — an
"agent" in the UI — is app-owned scratch space the planner's own file tools may create, write
and delete inside freely, the same ownership `data/pocketagent.db` already has. One `Pocket
Agent` workspace is seeded once at `<dataDir>/planner-workspaces/default/` (the *directory*
keeps its `default` name always; only the *display* name a user sees was renamed — a rename
never touches the directory, see `PlannerWorkspaceRegistry.rename`), guarded by a settings
flag so deliberately removing it does not silently resurrect it on the next boot — the same
discipline `workspaces_seeded` applies to project folders.

**A planner workspace's directory can also be user-chosen, not just app-created.**
`PlannerWorkspaceRegistry.create`'s `opts.path` (wired from `CreatePlannerWorkspaceRequest.path`,
picked via the same host directory browser `AddProject` uses for a project folder —
`PlannerDirectoryPicker`) points an agent at an arbitrary existing directory instead of a fresh
one under the planner workspaces root; `opts.create` allows a not-yet-existing one, mirroring
`WorkspaceRegistry.add`'s own `create` flag. This is a deliberate widening, not an oversight:
picking a path here hands that agent's tools (`write_file`, `exec_command`, `rmdir`, ...) the
*same* full read/write/delete trust an auto-created scratch folder already has, just for a
directory a human chose — logged the same way `POST /api/workspaces/add` logs a project folder
being added. Two agents may never point at the exact same directory (checked at creation) to
avoid two "agents" silently sharing one identity for `PlannerWorkspaceRegistry.contains`.

**Each agent has its own default model and its own tool subset — "real multiple agents," not
just distinct names** (PA-6 round 4, reporter: "current multiple agents design is just name,
actual I need real multiple agents"). `planner_workspaces.default_model_id` seeds a new chat
created in that agent (`PlannerChatService.create` prefers it over the global last-used model);
each chat then keeps its own choice exactly as before, so this only changes what a *fresh* chat
starts with. `planner_agent_disabled_tools` stores only what one agent has *turned off* — the
catalog (`planner/tools.ts`) stays global and every tool defaults to enabled for every agent,
so a tool added to the catalog later reaches every existing agent with no backfill, and an
agent created before this feature existed is unaffected until someone explicitly restricts it.
This is the opposite structure from `planner_tool_approvals` (a record of a *decision made*,
worth keeping even for a deleted workspace) — a disabled-tool row is pure current configuration
of an agent that, once gone, makes the row meaningless, so it `ON DELETE CASCADE`s where
`planner_tool_approvals.workspace_id` deliberately has no FK at all. Enforced in two places, not
one: `driveLoop` excludes a disabled tool from the `tools` array sent to the model at all, and
`processToolCalls`/`resolveApproval` separately refuse to *execute* one even if a call for it
still arrives (a stale conversation from before it was disabled, a model that names it anyway)
— the same "the model choosing to call something is not this server's decision to trust
unchecked" posture `exec_command`'s own input validation already takes. A disabled tool's
refusal (`Tool "x" is disabled for this agent.`) is deliberately worded differently from an
unknown tool's (`Unknown tool: x`), so the transcript never conflates "doesn't exist" with
"exists but restricted."

**An existing agent's directory can be changed, not just chosen at creation** (PA-6 round 5:
"it lacks a way to change existing agent workspace directory"). `PlannerWorkspaceRegistry.setPath`
shares its validation with `create`'s own `opts.path` branch (must exist unless `create` is set,
must be a directory, must not collide with another agent's) via a private
`resolveWorkspaceDirectory` helper. It deliberately moves nothing on disk: a chat's transcript
lives at `<path at the time>/.transcripts/<chatId>.jsonl`, and `workspacePathFor` reads the row's
`path` fresh on every turn, so the moment this returns, every existing chat in that agent starts
reading and writing under the *new* directory — whatever transcripts sat under the old one are
still there, just no longer reachable through this agent. The editor discloses this before
calling it, the same "explicit action, and it's logged" posture pointing a path at creation
already has.

**Tool enablement is two independent layers, not one** (PA-6 round 5: "in global setting, add
section called 'tools' ... you can disable or enable globally," on top of round 4's per-agent
subset). `planner_global_disabled_tools` is a flat table (no `workspace_id` at all) — deliberately
*not* folded into `planner_agent_disabled_tools` with a nullable scope the way
`planner_tool_approvals.scope` does, because there is no per-row scope ambiguity to resolve here:
a tool is either off for everyone or it isn't. `PlannerChatService.toolsFor` excludes a tool if
*either* layer disables it, and the global layer applies even to an orphaned chat with
`workspaceId: null` (a global switch has no agent identity to be scoped by, unlike the per-agent
layer, which such a chat has none left to be restricted by). `PlannerAgentToolInfo.enabled` is
therefore the *effective* state (global AND per-agent); `disabledGlobally` lets the agent editor
grey out a checkbox that would otherwise silently do nothing while the tool is off globally.
`toolUnavailableMessage` distinguishes all three refusal reasons in the transcript text itself
("Unknown tool," "disabled globally," "disabled for this agent") so none of the three ever reads
as one of the others.

**Editing an agent is its own page, not an inline row** (PA-6 round 5: "once user click edit, it
will open a new page of agent configure"). `PlannerAgentEditorPage` follows the exact
`CronJobEditorPage`/`WebhookEditorPage` prop contract (`agentId`, `onApiError`, `onDone`, optional
`onBack`) and route pattern: `{ name: 'planner-agent'; agentId: string }` in `useHashRoute.ts`'s
`Route` union, parsed from `#/planner/agent/:id` — checked *before* the existing `planner-chat`
regex (`#/planner/:chatId`) in `parse()`, the same "detail route before the generic one" ordering
`cronJob`/`webhook` already establish, since both planner detail routes share the `#/planner/`
prefix and a chat id could otherwise swallow the literal segment `agent`. `PlannerPage`'s own
Agents list stays a plain list — name, path, Edit (opens the editor), Delete (a `ConfirmDialog`,
never the underlying directory or that agent's chats) — creating a new agent is still its own
quick inline form there, since naming one and picking a scratch directory needs no dedicated page.
Every field in the editor auto-saves on change except the directory, which is the one field here
with a real, easy-to-miss consequence (see `PlannerWorkspaceRegistry.setPath` above) and so pauses
on its own `ConfirmDialog` before applying.

**A chat auto-titles itself from its first prompt, and a user can always override it** (PA-6
round 6: "all chat currently is 'untitled chat', after first prompt, agent should find a suitable
name"). `PlannerChatService.sendMessage` checks `chat.title === null` before persisting anything
else, so this fires at most once per chat and only on whichever message first has usable text —
an all-whitespace prompt leaves `title` `null` and it tries again next time.
`deriveChatTitle` (`planner/chats.ts`) is a "first non-empty line, truncated to 80 characters"
heuristic, deliberately mirroring rather than reusing `conversations/index.ts`'s own
`fallbackTitle` for a coding-agent session with no external title-generating process: that
function's Jira-webhook-specific parsing (extracting `[KEY] Summary`, stripping an untrusted
fence's preamble) doesn't apply to a prompt a human typed directly into a chat, and importing it
anyway would leave a Pocket Agent chat's title deriver carrying logic a future reader would have
to puzzle out the relevance of. That title needs to exist before the turn's own LLM call even
starts, so it is never the model's — but since PA-165 it is only *provisional*:
`scheduleAiTitle` then asks a model for a 3–7 word title in the background
(`planner/chat-title.ts`: the prompt fenced as data, the reply sanitised to one line of at most
60 characters) and swaps it in **only if the title is still the provisional one**, so a rename
made in the meantime always wins. The model is Settings → Providers and Models → "Title model"
(`titleModelId`, a `planner_models` row; must be catalogued, or the PATCH is a 400) else the
chat's own; the settings card says so when that sends the first message to another provider.
It never delays or fails a turn: any failure keeps the first-line title and logs one line. A
chat created *with* a title — a webhook's `[KEY] Summary`, a cron run, an MCP chat — is never
re-titled, which is also why no unattended trigger can spend a subscription provider on it.
`BuildAppOptions.plannerAiTitles` (on in the app, off in `createTestApp`) exists because the
extra request would otherwise consume a scripted fake LLM's replies; `settleAiTitles()` lets a
test wait for one.
`PlannerChatPage`'s header has an edit icon next to the title (new `edit` `IconName` — a bare
pencil, distinct from `compose`'s square-plus-pencil "write something new" glyph, which reads
wrong next to a title that already has text) that swaps it for an input; saving with an empty
value clears the title back to `null` rather than being rejected, the same "empty string means
unset" convention this app's other nullable-text settings use, and it's the deliberate way back
out of a bad auto-generated title without having to type a replacement. No new server route or
protocol type was needed for this half — `rename` (`PlannerChatService.rename`) and `PATCH
/api/planner/chats/:id` already existed and worked; only the frontend needed the affordance.

**A chat's transcript is the same `AgentEvent` union a structured session's own event stream
uses** (`packages/protocol/src/agent-events.ts`), not a parallel shape — reused directly so a
reopened Pocket Agent chat replays through the exact same `applyEvents` reducer the frontend
already has for a resumed structured session, rendering tool calls as real, expandable
`ToolCard`s. Persisted as JSONL on disk under `<workspace>/.transcripts/<chatId>.jsonl` — the
same "transcript is a file, the database only indexes it" split `conversations/index.ts`
already uses for Claude Code's own transcripts, with no `planner_messages` table. Every event a
turn produces — the user's message, each tool call and its result, permission events, the
final reply — is persisted in order, unlike the design's first cut, which kept only the user
message and final reply and discarded the tool trace; the fix (still tracked under PA-6)
followed a review round asking for exactly that visibility.

**The tool catalog** (`planner/tools.ts`) splits into read-only (`list_workspaces`,
`list_sessions`, `read_session_output`, `read_file`, `list_dir` — exempt from approval entirely) and
mutating (`send_instruction`, `write_file`, `edit_file`, `mkdir`, `rmdir`, `delete_worktree`,
`exec_command` — gated, see the invariants list). Every tool that touches a path resolves it
through the same realpath-then-containment check `workspaces/index.ts` already established,
extended to accept either a project workspace root or a planner workspace root.
`send_instruction` sends directly into a live session or resumes a stopped one exactly the
way `RunExecutor` does for cron/webhooks, including re-validating the session's `cwd` at call
time rather than trusting a cached value. `delete_worktree` calls the same `WorktreeService`
the UI's own worktree-delete flow uses, not a second implementation. In a PA-198 review-loop
orchestration chat, `PlannerChatService.toolsFor` exposes the read-only `get_review_loop` ledger
tool (hidden on ordinary chats and omitted from Settings → Tools), restricts mutating tools strictly
to subagent orchestration (`start_subagent_session`, `send_instruction`, `stop_subagent`) plus Jira
MCP calls (`gateToolCall` blocks non-Jira mutating MCP tools and hides `bash`/`write_file`), and
delegates the chat's subagent action budget to the loop's durable `(maxRounds + 1) × 2` ledger cap
instead of the default 3-action wake-turn cap. In a PA-200 epic orchestration chat, `toolsFor`
similarly exposes `get_epic_ledger` and `update_epic_ledger` (both hidden on ordinary chats and
omitted from Settings → Tools), restricts mutating tools strictly to `coding_agent` subagent tools
(`start_subagent_session` refuses `kind: 'pocket_agent'`), `update_epic_ledger`, and PA-198's
allowlisted Jira MCP tools (`jira_add_comment`, `jira_edit_comment`, `jira_transition_issue`, and
labels-only `jira_update_issue` bound to `jiraMcpRegistryId` or the sole enabled Jira MCP registry),
and delegates the subagent action budget to the epic ledger's frozen `children × (maxRounds + 1) × 2`
cap.

**PA-56 / PA-227 adds settings access**: `read_settings` (read-only) and six mutating tools —
`update_settings`, `create_webhook`, `update_webhook`, `update_cron_job`,
`update_custom_claude_provider`, `update_telegram_bot` — so a chat can act on a request like "change
the Jira webhook's project map" or "create a Forgejo webhook" without a human opening the Settings
page. Create/delete of the other resources and deleting webhooks remain out of scope. Each mutating
tool runs through the *same* validation its own HTTP route does — never a second copy — via a
validator factored out of the route module itself (`resolveWebhookCreateSpec` /
`resolveWebhookUpdatePatch` in `routes/webhooks.ts`, `resolveCronJobUpdatePatch` in `routes/cron.ts`;
the provider/bot routes had no extra route-level validation to factor out, so their tools call
`CustomClaudeProviderStore.update`/`TelegramBotStore.update` directly after the same Zod schema the
route uses). `create_webhook` refuses `skipPermissions*`/`yoloEnabled`/`skipToolApprovals*` and
client-supplied secret/token inputs, and returns `{ webhook, secret, token? }` once (matching
`POST /api/webhooks`) so an agent can finish configuring Jira, Forgejo, or Bamboo; `read_settings`
and `update_webhook` stay strictly secret-free. Two other things are refused unconditionally, not
merely left off a parameter list: `update_settings` explicitly rejects a patch naming
`skipPermissionsEnabled` — the global switch is not one of the four documented overrides of the
"never default to skipping approval" invariant and PA-56 deliberately did not make it a fifth, on the
reporter's own answer ("not available to this tool, user must flip the switch") — and
`update_custom_claude_provider`/`update_telegram_bot` refuse a patch naming `apiKey`/`botToken`
outright, so a turn can never make a plaintext secret part of this chat's own persisted transcript;
the JSON-schema `parameters` sent to the model don't even list those fields, and the runtime check is
the belt-and-suspenders half. `read_settings` reuses `buildRuntimeSettingsSnapshot` (`settings/index.ts`)
for the general section and each store's own already-redacted `list()` for the rest, so nothing here
can leak a webhook secret, a provider API key, or a Telegram bot token — none of those are ever
returned by any read route either, by the invariants list. `PlannerToolDeps.webhooks`/`.cron` are
the one pair of dependencies here threaded in *after* construction (`PlannerChatService.attachRunServices`,
called once from `app.ts`) rather than through the constructor, because `app.ts` builds `cron`/
`webhooks` after `plannerChats` (each of them needs `plannerChats` itself, to drive a Pocket Agent
run) — passing them the other way at construction time would be a genuine cycle.

**A skill crosses into a project only when a human exports it** (PA-55). PA-38 gave Pocket
Agent its own skills (`planner/skills.ts`), and round 2 added a one-way *import* from a project's
`.claude/skills/` or `.agents/skills/`. `POST /api/planner/skills/:id/export`
(`SkillRegistryService.exportToProject`) is the reverse direction. It copies one catalog skill,
global or one agent's own, into a project so a `claude`/`codex` session there can load it. Both
directions read one table, `SKILL_PROJECT_DIRS` (`packages/protocol/src/planner.ts`), so they
cannot disagree about where a coding agent looks. The user picks the target directories for each
export, and both are on by default. This is the first structured path from Pocket Agent scratch
space into a tree a coding agent treats as *source*, so its rules are about writing nothing else:
- The skill is named by id and re-checked against the trusted roots, as `loadSkillBody` does.
- The destination goes through `resolveWorkspacePath`, and a planner workspace is refused even
  when it sits inside a project folder.
- `.claude/skills` is realpath'd after it exists and must still be inside the project, because a
  `.claude` symlink out of the repository passes the containment check on the project path.
- Only regular files and directories are copied (each file opened `O_NOFOLLOW`). A symlink in
  the skill's folder is refused, never followed, and the copy is capped at 1 MiB / 200 files.
- Every target is checked before anything is written. A collision is a 409 with nothing written,
  and a confirmed overwrite is built in a sibling temp directory and swapped in by `rename`.
- Nothing touches git: the files are untracked changes, and the dialog says so.

**The approval gate needed no new rule, and that is the design rather than an omission.**
There is no `export_skill` planner tool and no `/mcp` tool. The click is the decision, and a
model that wants a skill in a project still has to use `write_file`, gated as ever. A test pins
that neither catalog grows one. The export is not routed through `RunQueue` (a few files a
person chose to write), but a mid-turn session in that tree is reported (`busy`) rather than
hidden. Known limitation: an export is a copy that then diverges, like a PA-70 template, so later
edits to the Pocket Agent's copy are not synced.

**A turn is streamed at both levels, not request/response.** `PlannerChatService.sendMessage`/
`resolveApproval` (`planner/chats.ts`) are async generators that `yield` one `AgentEvent` at a
time as each step of the turn happens; `routes/planner.ts`'s `streamPlannerEvents` drains one
onto the HTTP response as `text/event-stream` frames, and the browser reads it via `fetch` + a
manual `ReadableStream` reader (`api/client.ts`'s `streamPlannerEvents`) rather than
`EventSource`, since sending a message needs a POST body. The upstream LLM call itself is also
streamed (`llm-client.ts`'s `streamComplete`, `stream: true`): it parses the upstream provider's
own OpenAI-compatible SSE format and re-yields each content delta as a `text_delta` `AgentEvent`,
so the final reply fills in token-by-token the same way a structured session's own turn does — a
tool call's bar, by contrast, still only appears once the whole call is known, since a partial
tool call is not executable. `text_delta` is deliberately never persisted (`driveLoop` yields it
directly, bypassing the `emit()` helper that every other event goes through) — only the fully
assembled `text` event survives to the transcript, the same "deltas are transport, not history"
split a structured session's own JSONL transcript already relies on, so reopening a chat replays
the finished reply as one block rather than re-streaming it. Both service methods validate
synchronously *before* their first `yield` (chat exists, an approval id is still pending, an
LLM endpoint is configured), so a precondition failure can still answer a normal HTTP error
status; past that point the service never throws again — an in-flight failure (e.g. the LLM
endpoint erroring) becomes an in-band `text`/`turn_complete(isError: true)` event instead,
because headers are already committed by then and there is no status left to change.

**`turn_complete`'s stats are LLM time only.** `finishTurn` populates `durationMs`/
`inputTokens`/`outputTokens`/`completedAt` (the last one new, and optional on the shared
`TurnCompleteEvent` — a structured session's own `normalize.ts` doesn't set it) so the same
`TurnFooter` a structured session's turn already renders through also shows Pocket Agent's
tokens/sec, token totals, and a local-timezone timestamp with zero new frontend code.
`PlannerTurnStats` (`planner/chats.ts`) threads a running total across every LLM round trip a
tool-calling turn makes — and across an approval pause, via `PendingPlannerTurn.stats` — but
`elapsedMs` only ever accumulates time spent actually waiting on `streamComplete`, never tool
execution and never a human's approval-pause time; the latter is arbitrary and would make
tokens/sec meaningless. Token counts come from `stream_options.include_usage: true`, sent on
every request; not every OpenAI-compatible implementation honors it, so `usage` — and therefore
the rendered token/tps bits — is `null` rather than a fabricated zero when a provider never
reports one.

**The approval gate is a pause, not a block.** See the invariants list for the full mechanics
(`planner/approval.ts`); the short version is that a mutating tool call with no remembered
decision emits a `permission_request` event and ends that leg of the stream rather than
holding the connection open, and a second request (`POST .../approvals/:id`, itself another
streamed response) resumes it. The pause card in the UI is a deliberately plain stand-in for
the real `ApprovalSheet` — driven by the same `TranscriptState.pending` the real sheet reads,
just with its own four choices (once / remember for this workspace / remember globally / deny)
instead of `ApprovalSheet`'s two, since the shared `PermissionDecision` type has no
workspace/global concept of its own.

### The Pocket Agent loop: context budget, compaction, tool hygiene (PA-121)

The loop was compared against pi's (`earendil-works/pi`), and the gaps closed here were all
silent failures: a long chat overflowed the model's window and then failed every turn, a
malformed tool call ran with `{}`, a dead stream held the turn forever, a backgrounded process
hung `bash` past its timeout. Steering while busy, prompt caching, cost tracking and image
budgeting were deliberately left for PA-122 (below).

**Context is a token budget, not 20 turns.** Each `planner_models` row may set
`context_window`/`max_output_tokens`; unset falls back to `KNOWN_MODEL_WINDOWS`
(`planner/context-budget.ts`, matched on the id without its `provider/` prefix) and then to
128k / 16k. A request is estimated at chars÷4 plus a flat 1 200 tokens per image (a base64
data URL is not billed by its length), and `TokenCalibration` scales that per chat by the
provider's own `prompt_tokens` for the previous request — a ratio, clamped to [0.5, 4], so it
survives compaction and restarts degrade it to 1 rather than to a wrong figure. `max_tokens` is
sent **only** for a row that sets an output limit, because several OpenAI-compatible servers
reject the field.

**Compaction appends; it never rewrites.** Past `contextWindow − compactionReserveTokens`
(default 16 384), `compactChat` summarizes the older part with the chat's own model (the
reporter's choice: no separate compaction model) into pi's structured format, and appends a
`context_compaction` event. `projectContext` (`planner/compaction.ts`) is the single rule for
what a turn sends: the latest summary, then the events from its `firstKeptEventId` on. So the UI
still replays everything, and a bad summary costs a worse next turn, never lost history. Three
rules carry it. A cut never separates a `tool_use` from its result (providers reject an orphan
`tool` message), so it lands only on a prompt, a text, or the first call of a batch. A later
compaction is handed the previous summary to *update*, so what was learned before the first one
survives the second. And a summary that stopped at `length`, called a tool or came back empty is
rejected, with nothing recorded — a partial summary would silently replace history with less
than it claims. `keepRecentTokens` is capped at half the threshold so a small model is actually
shrunk. An overflow error from the provider compacts keeping as little as `/compact` does — the
estimate was wrong by definition — and retries that round trip **once**. `/compact [focus]` is
a web slash command, a Telegram one, and `POST /api/planner/chats/:id/compact`. With compaction
switched off the PA-29 20-turn window and its memory fold still apply; with it on, the summary
(capped) is what is saved to memory instead. `context_compaction` is in the `AgentEvent` union
but is planner-only — no structured session emits it, so it never reaches a WebSocket frame and
needed no `PROTOCOL_VERSION` bump.

**One system message, and it now always exists.** `buildSystemMessage` is
`basePlannerSystemPrompt` (where the agent runs, its workspace directory, that tool output is
data, a denied call is not retried unchanged), then the persona sections, then the workspace
brief (`WORKSPACE.md`), then any server-verified webhook/orchestration authorization note
(`buildWorkflowAuthorizationNote`, built strictly from server-owned DB rows for live epic
orchestrations, live review loops, and authenticated webhook deliveries so pre-authorization
lives in the `system` message rather than beside untrusted Jira prose in the `user` turn),
then the ranked memories. It used to be up to two system messages, and none at all for an
unconfigured agent.

**User-saved vs. automatic memories (`origin: 'user' | 'auto'`).** `planner_memories.origin`
separates explicitly saved memories (`'user'`, created via `POST /api/planner/workspaces/:id/memories`,
promoted via `PATCH /api/planner/memories/:id`, or written by interactive `memory_save` with
`tier: 'long'`) from automatically extracted ones (`'auto'`, rolling-window/compaction folds and
nightly consolidation outputs; existing rows backfill to `'auto'`). `'user'` memories are never
read, rewritten, or deleted by `MemoryConsolidationService`, never evicted by `'auto'` traffic,
and keep their full importance without the 3-day decay during search. Automated chats
(cron, webhook, review-loop, epic orchestration, and descendant pocket subagents) never write
`'auto'` folds or consolidation entries, are refused by `memory_save`, and filter both pre-turn
injection and `memory_search` to `origin: 'user'` (surfaced as `memoryOriginFilter: 'user'` in
`context-preview`). `buildMemorySystemMessage` renders `'user'` and `'auto'` under separate
headings, with `'user'` memories framed to yield to server-authorized task instructions.

**A tool call is validated before the gate, and refused before a human is asked.**
`prepareToolArguments` (`planner/tool-args.ts`) parses the arguments and checks them against
the tool's own `parameters`, coercing the usual model mistakes (`"5"`, `"true"`, an array sent
as a JSON string) and dropping unknown keys, and otherwise answers with the field and what was
received. Invalid JSON is kept in `tool_use.input` under `_invalidArguments` so the next round
trip shows the model what it sent. A tool may declare `prepareArguments` for shapes known to be
unambiguous but wrong (`edit_file`'s). A reply that ended `finish_reason: length` with tool calls
in it runs none of them — streamed JSON cut short can still parse. Narration written before a
tool call is persisted as `text` with `interim: true` and replayed in the same assistant message;
Telegram, MCP's `lastTurnText` and subagent summaries skip interim text, so they still relay only
the answer. An error result reaches the model as `Error: …`, a `tool_use` with no recorded result
(an approval lost to a restart) says so instead of replaying `''`, and `capToolOutput` keeps both
ends of anything over 50 000 characters.

**The LLM client retries, and gives up on a silent stream.** `PlannerLlmClient.streamComplete`
retries 408/409/429/5xx, network errors and an empty or idle stream up to 3 times (2 s doubling,
jittered, `retry-after(-ms)` honoured up to 60 s), but **only an attempt that streamed nothing**
— a retry after a delta would show the user the same text twice. Quota errors and overflows are
never retried (`planner/llm-errors.ts` classifies them from the body, since providers report
either with a 429 or a 400). Each retry is an `info` notice, which Telegram ignores and
`eventsToLlmMessages` drops. `llmIdleTimeoutSeconds` (default 300, 0 = off) bounds a wedged
connection — nobody's decision, not a timeout on an approval. An LLM failure is now an `error`
notice rather than assistant text, so it is no longer replayed to the model as something it said.
The Settings "Test" button does not retry.

**`bash` settles on exit and kills its process group.** stdin is `/dev/null` (a command
reading it used to wait out the timeout); the shell is `detached` so a timeout or an interrupt —
the turn's `AbortSignal` now reaches tools as `PlannerToolDeps.signal` — kills the whole group,
not just the shell; and the call settles on `exit` plus 100 ms of quiet rather than on `close`,
which waited for any background process still holding the pipes. A deliberately backgrounded
process is left running. Output keeps the *tail* (2 000 lines / 50 KB) with the full output saved
mode 0600 under the chat's workspace `.tool-output/` (pruned after a day), which `read_file` can
open; a non-zero exit is `isError`. `-l` stays, for the PATH reasons above.

**File tools.** `read_file` pages (`offset`/`limit`, 2 000 lines / 50 KB a page, with the offset
to continue from) and refuses binary files — except an image (PNG/JPEG/GIF/WebP, sniffed by magic
bytes, up to `MAX_IMAGE_BYTES`), which it returns *as an image* so an agent can look at a
screenshot it took with `playwright-cli` rather than reasoning about pixels from source.
`PlannerToolResult.image` → `ToolResultEvent.image` (stored inline, like `UserPromptEvent.image`)
→ `eventsToLlmMessages`, which sends a batch's images as one `user` message *after* its `tool`
messages, because the OpenAI-compatible format has no image part for a `tool` message and nothing
may sit between `tool_calls` and their results. `budgetContextImages` then applies unchanged
(text-only note, newest four, oversize), and the tool card shows the image. `edit_file` (mutating, gated) replaces `oldText`s that
must each occur exactly once, all matched against the original, overlaps refused; a tolerant
match (trailing whitespace, typographic quotes and dashes) rewrites only the lines it touches and
only trusts a mid-line position where normalization kept the line's length. CRLF and a BOM
survive. The web renders `edit_file`/`write_file` input as a diff, on the card and in the approval
sheet. `list_dir` is new and read-only. `grep_files`/`find_files` use ripgrep/fd when they are on
`PATH` (`.gitignore`-aware; every Docker image ships both) and grep/find otherwise. A batch of two or more calls that are all in
`PARALLEL_SAFE_TOOLS` runs concurrently with results persisted in the model's order; any batch with
anything else in it is sequential exactly as before, so the approval pause is untouched.

### The Pocket Agent loop, continued: steering, caching, cost, images (PA-122)

**A message sent mid-turn is queued, not refused.** `POST /api/planner/chats/:id/queue` writes a
`planner_prompt_queue` row, and the message is delivered at the next safe point: after the
running turn's current tool batch (`deliverQueuedPrompts`, called only where `processToolCalls`
hands back to `driveLoop`, so it can never land between a `tool_use` and its result), or — if
the model finishes first — as the next turn. It is the human-prompt queue's rules again: never
silent (every change is a `prompt_queue` snapshot to observers, never persisted), never lost (a
row, so a forced restart delivers it at boot via `resumeQueuedPrompts`), always cancellable
(`DELETE …/queue/:promptId`). `POST …/messages` **still answers 409** for a busy chat: cron,
webhooks and MCP rely on that, and steering is for the person at the chat — the web page and
Telegram queue, nothing unattended does. Queueing while a turn is parked on an approval is
allowed and answers nothing; the message waits behind the approval. Interrupt keeps the queue
(it becomes the next turn); `/clear` and deleting the chat discard it.

`drainNext` is the one "the chat just went idle" step every path calls, and its order is the
design: the person's queue first, then the subagent mailbox, which is still delivered only at
idle (a wake turn is never steered into). A steer that lands in a *wake* turn makes it the
person's — `activeWakeTurns` cleared, a human's spawn budget restored. `busyWithPlannerLoop`
counts a queued message as planner work, so Gemini Live cannot take the chat in the instant
before the follow-up starts; while live, typed text goes to Gemini and the queue route refuses.
`queueDrainInProgress` is load-bearing: a follow-up that fails its preconditions would otherwise
restart itself synchronously from its own `finally`. Such a queue is marked stalled and left
visible rather than retried; a new message, a cancel or the next turn clears it. Telegram keeps
one relay per chat until `whenIdle` fires, rather than one per turn, or the follow-up's reply
would reach nobody — and one, so a steer and its turn are not forwarded twice.

**Prompt caching** (`prompt-cache.ts`). `parseUsage` reads the cache from every usage shape —
`prompt_tokens_details.cached_tokens`, Anthropic-style `cache_read_input_tokens` /
`cache_creation_input_tokens` (normalised when a proxy left them out of `prompt_tokens`), and a
reported `usage.cost` — so the footer's "(N cached)" works for OpenAI and DeepSeek with no
markers at all. Markers are per model (`planner_models.prompt_caching`, null = on for Claude
ids), because a strict OpenAI-compatible server 400s on `cache_control`; a refusal is one
notice and the turn continues unmarked. Three breakpoints: the *stable* part of the system
message, the last tool, the last user/tool message. The ranked memories sit after the first
breakpoint because they change per turn, and are ranked once per turn (`turnMemories`) so the
system message is stable across a tool loop.

**Cost** (`cost.ts`). Optional per-model prices, USD per million tokens; a provider-reported
cost wins. `costUsd` is **null, never 0**, when the model has no input/output price or any
round trip of the turn reported no usage — an understated figure would read as a fact. The
prices are an operator's numbers, not a bill, the same caveat a custom Claude provider carries
the other way. They travel with exports and the Hub's `planner-provider` template, which
carries every optional model field (`PlannerModelOptionalFields`) instead of id and label only.

**Multiple OpenAI-compatible providers (`planner_providers`, PA-148).** `planner_providers`
(`id`, `label`, `kind` — `'openai-compatible'` in phase 1 — `base_url`, `secret_ciphertext`
encrypted via `crypto/secret-box.ts`, `allow_unattended`, `sort_order`, `created_at`,
`last_tested_at`, `last_error`) replaces the single `planner_llm_base_url` /
`planner_llm_api_key` endpoint in `settings`, and `planner_models.provider_id` (`REFERENCES
planner_providers(id) ON DELETE CASCADE`) attaches each model catalog row to its provider. On
upgrade, existing `planner_llm_base_url` / `planner_llm_api_key` settings migrate into a
`"Default"` provider (following PA-28's deferral rule when `POCKETAGENT_SETTINGS_ENC_KEY` is
unset rather than writing plaintext into `planner_providers` or failing boot), and existing
`planner_models` rows attach to it. Provider API keys are write-only (no reveal route; blank
`apiKey` on `PATCH /api/planner/providers/:id` keeps the stored key, `clearApiKey: true` clears
it). **Wire contract for model references:** `PlannerChat.lastModelId`,
`PlannerWorkspace.defaultModelId`, `PlannerSettingsDto.lastModelId`, `CronJob.model` (for
`pocketagent`), `Webhook.model` (for `pocket:*`), and MCP `create_pocket_chat.modelId` carry
`PlannerModel.id` (the `planner_models` row UUID), with a migration mapping existing bare
`model_id` strings to the first matching row by `sort_order`; an unmatched value stays
resolvable by the old bare-string rule (`resolvePlannerModel`) against the default/first
provider so nothing breaks. `PlannerLlmProvider` (`streamComplete`, `listModels`, `test`, with
`PlannerLlmClient` as the OpenAI-compatible implementation) and `PlannerChatService.clientFor`
route chat turns, compaction, memory consolidation, subagents, model discovery, and the model
`Test` button to each model's own provider. `PATCH /api/planner/settings` remains a one-release
updated `PlannerModel` DTO.

**Claude subscription provider (`claude-oauth`, PA-149).** `PlannerProviderKind` widens to
`'openai-compatible' | 'claude-oauth'`, implemented by `ClaudeOAuthPlannerProvider`
(`planner/claude-oauth.ts`) and `planner/claude-messages-translator.ts` (ported from OmniRoute,
MIT). It calls Anthropic's Messages API (`POST /v1/messages?beta=true`) directly with the
operator's Claude subscription credential rather than spawning the `claude` CLI, and **never
reads or writes `~/.claude/.credentials.json`** (which the CLI owns and whose refresh rotation
would sign one side out). Two credential modes live inside `planner_providers.secret_ciphertext`
(AES-256-GCM via `secret-box`, never returned or logged): (1) a `claude setup-token` (typically
starting with `0AGY...` or `sk-ant-oat...`, inference-only, validated with a live `max_tokens: 1`
request before saving, no refresh token); or (2) a copy-paste PKCE S256 OAuth sign-in (`POST /api/planner/providers/:id/oauth/authorize`
and `.../oauth/exchange`, client ID `9d1c250a-e61b-44d9-88ed-5944d1962f5e`, scopes
`user:profile user:inference user:sessions:claude_code`, redirect
`https://platform.claude.com/oauth/code/callback`) with per-provider serialized refresh token
rotation (`inFlightRefreshes`) and atomic SQLite persistence (`invalid_grant` surfaces as "sign
in again"). Requests start minimal — `Authorization: Bearer`, `anthropic-version: 2023-06-01`,
`anthropic-beta` (`claude-code-20250219`, `oauth-2025-04-20`, `interleaved-thinking-2025-05-14`,
`fine-grained-tool-streaming-2025-05-14`, `prompt-caching-scope-2026-01-05`, plus
`effort-2025-11-24` and `pdfs-2024-09-25` when used), `User-Agent: claude-cli/<ver> (external, cli)`
(resolved once from `claude --version` or `2.1.280`), `x-app: cli`, and the two un-cached
Claude Code system blocks (`x-anthropic-billing-header: cc_version=<ver>; cc_entrypoint=cli; cch=00000;`
and `"You are Claude Code, Anthropic's official CLI for Claude."`) ahead of Pocket Agent's
own system message, with no evasion layer. `buildAnthropicMessagesRequest` and
`AnthropicMessagesSseParser` translate OpenAI-shaped messages, `tool_calls`/`tool` results
(enforcing strict `tool_use` → `tool_result` adjacency), base64/URL images, PDF `document`
blocks, adaptive/budget thinking, and our three `cache_control` breakpoints, while `parseUsage`
reads native `input_tokens` (additive with `cache_read_input_tokens` + `cache_creation_input_tokens`)
and `output_tokens`. `CLAUDE_OAUTH_PROVIDER_DISCLOSURE` is shown in **Settings → Providers and Models**
(not on the chat screen, PA-152; covers subscription use, ToS/enterprise seat policy risk, 5h/7d windows rather than per-token billing),
`GET /api/planner/providers/:id/usage` reads `/api/oauth/usage`, `allowUnattended` (off by
default) gates cron, webhook, and MCP-started chats (`unattendedPlannerModelProblem`), and
`PlannerProviderTemplatePayload` rejects `claude-oauth` so personal subscriptions are never
exported as Hub fleet templates.

**Codex (ChatGPT) subscription provider (`codex-oauth`, PA-150).** `PlannerProviderKind` widens
to `'openai-compatible' | 'claude-oauth' | 'codex-oauth'`, implemented by
`CodexOAuthPlannerProvider` (`planner/codex-oauth.ts`) and `planner/codex-responses-translator.ts`
(ported from OmniRoute, MIT). It calls OpenAI's ChatGPT Codex Responses backend
(`POST https://chatgpt.com/backend-api/codex/responses`, always streamed SSE) with the operator's
ChatGPT subscription OAuth token rather than spawning the `codex` CLI or `codex app-server`. Two
credential modes live inside `planner_providers.secret_ciphertext` (AES-256-GCM via `secret-box`,
never returned or logged): (1) our own device-code login (`POST /api/planner/providers/:id/codex/device/start`
→ `https://auth.openai.com/api/accounts/deviceauth/usercode` with client ID
`app_EMoamEEZ73f0CkXaXp7hrann`, verification at `https://auth.openai.com/codex/device`, polling
`.../deviceauth/token` for `{ authorization_code, code_verifier }`, and exchanging at
`https://auth.openai.com/oauth/token` with `redirect_uri: https://auth.openai.com/deviceauth/callback`,
trying server-side first and falling back to browser-side via `.../codex/device/complete` if
`auth.openai.com` blocks the host IP), extracting `chatgpt_account_id` and `chatgpt_plan_type`
from the `https://api.openai.com/auth` JWT claim and refreshing ~5 minutes before expiry via a
per-provider serialized form POST (`grant_type=refresh_token`, `refresh_token`, `client_id`,
**deliberately omitting `scope`**) persisted atomically to SQLite (`refresh_token_reused`,
`invalid_grant`, `token_expired`, `invalid_token`, or `401` surface as "sign in again"); or
(2) `cli-readonly` mode, which re-reads `~/.codex/auth.json` (`$CODEX_HOME/auth.json` or
`POCKETAGENT_CODEX_AUTH_FILE`) read-only on every request, **never writes or refreshes that
file**, and fails with `"run codex once to refresh"` when expired. Requests send
`Authorization: Bearer <token>`, `chatgpt-account-id`, `originator: codex_cli_rs`,
`Version: <ver>` (resolved from `codex --version` or `DEFAULT_CODEX_CLIENT_VERSION = '0.159.2'`),
`Openai-Beta: responses_websockets=2026-02-06`, `User-Agent: codex_cli_rs/<ver> (...)`, and
`session_id: <chatId>` with body `{ stream: true, store: false, instructions, input, reasoning, include: ["reasoning.encrypted_content"], prompt_cache_key: <chatId> }`
and strip backend-rejected parameters (`max_tokens`, `max_output_tokens`, `temperature`, `top_p`,
`user`, `truncation`, etc.). `buildCodexResponsesRequest` and `CodexResponsesSseParser` translate
the first system message to `instructions`, later system messages to `developer` items, multimodal
user parts to `input_text`/`input_image`/`input_file`, assistant `tool_calls`/`tool` results to
paired `function_call`/`function_call_output` items, and model effort suffixes (`-low`, `-medium`,
`-high`, `-xhigh`) to `reasoning.effort`, while carrying `reasoning.encrypted_content` items
forward across tool-loop round trips (persisted on `ThinkingEvent.encryptedContent` /
`reasoningItemId`). `CODEX_OAUTH_PROVIDER_DISCLOSURE` is shown in **Settings → Providers and Models**
(not on the chat screen, PA-152), `GET /api/planner/providers/:id/usage` queries
`GET https://chatgpt.com/backend-api/wham/usage` (falling back to cached `x-codex-5h-*` /
`x-codex-7d-*` response headers), `allowUnattended` (off by default) gates cron, webhook, and
MCP-started chats, and `PlannerProviderTemplatePayload` rejects `codex-oauth`.

**Antigravity (Google) subscription provider (`antigravity-oauth`, PA-151).** `PlannerProviderKind`
widens to `'openai-compatible' | 'claude-oauth' | 'codex-oauth' | 'antigravity-oauth'`, implemented
by `AntigravityOAuthPlannerProvider` (`planner/antigravity-oauth.ts`) and
`planner/antigravity-gemini-translator.ts` (ported from OmniRoute, MIT). It calls Google's Cloud
Code Assist backend (`POST {base}/v1internal:streamGenerateContent?alt=sse`, trying
`https://daily-cloudcode-pa.googleapis.com` then falling back to
`https://cloudcode-pa.googleapis.com` on 429/404/5xx) directly with the operator's Antigravity
login rather than spawning the `agy` CLI. Two credential modes live inside
`planner_providers.secret_ciphertext` (AES-256-GCM via `secret-box`, never returned or logged):
(1) `cli-import` (default when `~/.gemini/antigravity-cli/antigravity-oauth-token` or
`POCKETAGENT_AGY_OAUTH_TOKEN_FILE` exists, surfaced as `hasLocalAgyAuth` on
`GET /api/planner/providers`), which reads the CLI's `refresh_token` strictly read-only, **never
writes or modifies the CLI's file**, and refreshes our own access token via
`POST https://oauth2.googleapis.com/token` (Google does not rotate this refresh token on refresh;
verified empirically on Linux x86_64 that `agy models` still works afterwards, and if `invalid_grant`
occurs in `cli-import` mode it automatically re-reads the CLI file once in case the operator ran
`agy auth login` again); or (2) a separate Google OAuth flow (`POST .../oauth/authorize` and
`.../oauth/exchange`, scopes `cloud-platform`, `userinfo.email`, `userinfo.profile`, `cclog`,
`experimentsandconfigs` with no `openid`, loopback `http://127.0.0.1:<port>/oauth-callback`
redirect URL paste step). Project discovery calls `POST /v1internal:loadCodeAssist` with
`{ ideType: 9, platform, pluginType: 2 }`, caching `cloudaicompanionProject` on the provider row
and calling `onboardUser` only for a separate OAuth login with no project. Requests send
`Authorization: Bearer <token>`, `x-goog-user-project`, and the real host's CLI User-Agent
`antigravity/cli/<ver> (aidev_client; os_type=...; arch=...; auth_method=consumer)` (version
resolved once from `agy --version` or `DEFAULT_ANTIGRAVITY_CLI_VERSION = '1.2.6'`; verified
empirically that `os_type=linux; arch=x86_64` is accepted). Because Cloud Code Assist filters or
429s large custom `systemInstruction` payloads and Claude/Anthropic identity strings,
`PlannerChatService.buildTurnContext` (`injectSystemIntoUserTurns`) places `basePlannerSystemPrompt`
+ persona into the first user message and per-turn dynamic memories into the last user message on
`antigravity-oauth` while `buildAntigravityGeminiRequest` sets `systemInstruction` to
`ANTIGRAVITY_DEFAULT_SYSTEM`, keeping `contents[0]` and all prior turns byte-identical across turns
for Gemini implicit context caching. Tool schemas are cleaned by `cleanJSONSchemaForAntigravity`
(`$ref` inlined, `anyOf`/`oneOf` flattened, unsupported keywords stripped while server-side
`prepareToolArguments` still validates against the original schema), and Gemini 3
`thoughtSignature` on `functionCall` parts is persisted on `ToolUseEvent.thoughtSignature` and
replayed across tool loops and approval pauses (falling back to `"skip_thought_signature_validator"`
only for legacy history). Model discovery calls `POST /v1internal:fetchAvailableModels` (returning
each model's real API key, e.g. `gemini-3.7-flash-high` or `fable-2.0`, with static fallback),
`GET /api/planner/providers/:id/usage` reads `remainingFraction` / `resetTime` from
`fetchAvailableModels` and `/v1internal:retrieveUserQuota`, `ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE`
is shown in **Settings → Providers and Models** (not on the chat screen, PA-152), `allowUnattended` (off by default) gates unattended triggers, and
`PlannerProviderTemplatePayload` rejects `antigravity-oauth`. In **Settings → Providers and Models** (`ProvidersAndModelsPage.tsx`, PA-152), each provider card and its Models subsection are collapsible, and each model row renders as a single compact line (`label`, `(modelId)`, `Edit`, `Test`, `Remove`) that expands its full configuration and pricing form with **Save** / **Cancel** only when `Edit` is clicked.

**Native Google AI Studio (Gemini) provider & model capability tags (`gemini`, PA-253).** `PlannerProviderKind`
adds `'gemini'` as a first-class API-key provider (`isApiKeyProviderKind('gemini') === true`,
excluded from `isSubscriptionProviderKind` and from `CustomClaudeProvidersSection` /
`custom-providers-store.ts`, which do not show or accept OpenAI/Anthropic endpoints for `gemini`).
Implemented by `GeminiApiPlannerProvider` (`apps/server/src/planner/gemini-api.ts`) sharing
generic Gemini schema cleaning, tool-call `thoughtSignature` LRU replay, multimodal `inlineData`
(images + PDFs), retry-info parsing, and SSE stream parsing in `apps/server/src/planner/gemini-common.ts`
with `antigravity-gemini-translator.ts` — without Antigravity's `v1internal` envelope,
`ANTIGRAVITY_DEFAULT_SYSTEM` workaround, or model aliases. Requests hit `<baseUrl>/v1beta`
(default `https://generativelanguage.googleapis.com`, editable for custom mirrors/proxies) with
native top-level `systemInstruction` and authenticate strictly via the `x-goog-api-key` header
(never a `?key=` query param), with encrypted write-only storage in `planner_providers.secret_ciphertext`
(widening the `planner_providers.kind` CHECK constraint in `migratePlannerProvidersSchema` via
`!sql.includes("'gemini'")` because `'gemini-oauth'` already contains the bare `gemini` substring).
Model discovery (`GET /api/planner/providers/:id/models/discover`) paginates `GET /v1beta/models`
across `nextPageToken` and returns **all** models (stripping `models/`) in `models[]` alongside
backwards-compatible `modelIds[]`, deriving `capabilities` (`'chat' | 'embedding' | 'live' | 'image' | 'audio'`)
from `supportedGenerationMethods` and `contextWindow` / `maxOutputTokens` from `inputTokenLimit` /
`outputTokenLimit` (`apps/server/src/planner/model-capabilities.ts`). Non-Gemini discovery also
populates `models[]` from upstream metadata or lightweight ID heuristics (`bge-`, `text-embedding`,
`realtime`/`live`, `imagen`/`dall-e`, `tts`/`whisper`). `planner_models.capabilities_json` is
nullable (`null` = legacy default `['chat']`), editable on every provider in `PlannerModelRow`,
carried in Hub `planner-provider` templates and JSON export/import, and used to filter Pocket Agent
chat, agent default, Chat titles, cron/webhook, and Autocomplete model pickers to `chat`-capable
models only. `GeminiApiPlannerProvider.test` uses `:streamGenerateContent` for chat models,
`:embedContent` for embedding-only models, and reports a clear REST limitation message for live-only
models. `GeminiLiveSettingsSection` keeps its independent `planner_gemini_api_key_enc` configuration.

**Images** (`image-budget.ts`, both sides). The browser downscales an attachment to at most
2000×2000 and ~4.5 MB of base64 (`apps/web/src/agent/image-budget.ts`) rather than refusing
photos over 5 MB — on the client because the server has no image library and `sharp` would be
a third native dependency. The server applies, to the *built messages* so the transcript keeps
every image: a text-only model (`plannerModelSupportsImages`, in the protocol package so the
composer can warn first) gets a one-line note per image; only the newest four images are
re-sent; one whose header will not parse or is over 8000 px is left out with a note rather
than failing the request. Unknown models are assumed to see images, as before.

### Artifacts shown in a reply (PA-177)

A Pocket Agent writes what it makes into its workspace's `artifacts/` folder (PA-128: writes
there are approval-exempt and listed in the Artifacts panel). It used to have no way to *show*
one. `[x](artifact:x.svg)` came out as an `<a>` with no `href`, because DOMPurify strips an
unknown scheme, and `[x](artifacts/x.svg)` resolved against the SPA's own URL. Both were dead
links. The system prompt now gives the syntax, `![caption](artifact:diagram.svg)` for an image
and `[text](artifact:report.md)` for anything else. The chat resolves it, using
`agent/artifact-refs.ts` inside `renderMarkdown`.

- **The reference is a name, never a URL.** The real URL depends on the chat id and, behind a
  Hub, on `/h/<hostId>/`, and a URL the model composed could point anywhere. `PlannerChatPage`
  provides `ArtifactHrefContext` (`components/FileChips.tsx`, beside `AttachmentHrefContext`),
  which maps a name to `plannerChatArtifactFileUrl`. The route resolves it against the chat's
  artifact folders, a document workspace's `outputs/` included, and re-checks containment. The
  resolver must be a stable function, because `markdown.ts` caches one `Marked` instance per
  resolver. `marked`'s global options are shared by every caller, so a per-call renderer could
  not go there.
- **An image is shown and linked.** png, jpg, gif, webp and svg become an `<img>` under the page's
  existing `img-src 'self'`, with the file name as a link under it. Either opens the file
  full size in a new tab. An SVG in `<img>` runs no script, which is why it qualifies and HTML
  does not. Any other type is a link, since `ARTIFACT_CSP`'s `frame-ancestors 'none'` keeps an
  HTML artifact out of an iframe. Both `artifact:` and `artifacts/` are accepted, because
  models write the second unprompted.
- **A reference that cannot resolve is text, never a dead link.** That covers one leaving the
  folder (`..`, a backslash, bad percent-encoding, control characters) and one in a transcript
  with no artifact route (a coding session, an approval sheet, so `null` resolver). The
  browser's check only keeps it from asking. The boundary is still the route's containment
  check, and the HTML still goes through DOMPurify.

Known limitations: a reference to a file that does not exist is a broken image (its link
404s); a file written by `bash` and never referenced gets no preview (that needs an
`artifacts/` listing diff at turn end); Telegram shows the markdown as written.

### Telegram channel (PA-53)

Telegram is a second front end onto `PlannerChatService`, built entirely by reusing patterns
that already existed for other triggers rather than inventing parallel ones —
`apps/server/src/telegram/` holds all of it, alongside `routes/telegram.ts` and
`packages/protocol/src/telegram.ts`.

**A bot is a secret-backed row, exactly like a custom Claude provider.** `TelegramBotStore`
(`telegram/bots-store.ts`) is `CustomClaudeProviderStore`'s shape with the `AgentRegistry`
wiring removed: the token is encrypted at rest with the same `crypto/secret-box.ts` primitive,
there is no reveal endpoint (editing leaves the token blank to keep the stored one), and a row
that cannot be decrypted degrades to `revealToken() => null` rather than throwing, so one bad
key cannot take the whole poller down. Unlike a provider, a bot is not pushed into a live
registry on mutation — nothing selects a bot the way an agent id is selected — so
`TelegramPollerService` simply re-lists enabled bots on its own fixed reconcile tick instead of
needing a push-on-mutation callback.

**A pairing (`telegram_links`) is `webhook_issue_sessions` transplanted**: a cache, not
history, of which Pocket Agent chat one Telegram chat id is talking to, keyed on
`(bot_id, telegram_chat_id)` and `ON DELETE CASCADE` from its bot for the same "a row here
outliving its bot is meaningless" reason that table CASCADEs from its webhook.
`workspace_id` is `SET NULL` rather than CASCADE, so deleting the Pocket Agent a pairing points
at surfaces as a repairable orphan instead of silently deleting the pairing — the same
distinction `planner_chats.workspace_id` already draws. `TelegramLinksStore` splits "patch one
field on an existing pairing" into dedicated methods (`setPlannerChatId`, `touchLabel`) rather
than one generic upsert, because `skip_tool_approvals` is a `NOT NULL` boolean with no
representable "leave unspecified" value the way a nullable `TEXT` column's
`COALESCE(excluded.x, table.x)` upsert idiom gets for free — a single upsert that only
sometimes received that field could not tell "explicitly false" from "not provided" once it had
already been converted to `0`/`1` for binding.

**Transport is long-polling, not an inbound webhook** (`telegram/poller.ts`,
`TelegramPollerService`), because this app's own default posture is loopback-bind and
"exposing this is a deliberate act" — a Telegram webhook would require a public HTTPS URL,
which support for a chat bot should not force on every installer just to work behind a NAT or
Tailscale. Shaped like `CronService`: `init()`/`stop()` wired into `app.ts` next to
`cron`/`webhooks`, but one self-rescheduling long-poll loop *per enabled bot* rather than a
shared fixed tick, since a real `getUpdates` call itself blocks server-side for up to
`LONG_POLL_TIMEOUT_SECONDS`. Every network call this service makes is outbound.

**`TelegramBridge` drives a chat turn exactly the way `RunExecutor.startPocketAgent` already
does for a webhook's Pocket Agent runs**: resolve-or-create the chat, `observe()` before
prompting (a turn that pauses for approval ends its generator while genuinely still running —
missing this would silently drop the pause), await the turn's first `next()` synchronously so a
precondition failure becomes an immediate reply rather than a background rejection, then drain
the rest in the background. An unpaired chat id gets a fixed refusal and touches nothing — no
chat, no LLM call — so an unauthorized id can never spend a token.

**There is no server-side slash-command mechanism for Pocket Agent chats to reuse.** The web
UI's `/clear`, `/context`, `/mcp` (`PlannerChatPage.tsx`) are intercepted entirely client-side
and call REST endpoints directly; none of that reaches the server as a chat message. Telegram
has no client-side JS, so `telegram/slash-commands.ts` + `TelegramBridge.runSlashCommand`
re-implement the same three commands server-side, directly against `PlannerChatService`/
`McpRegistryService` — a second, independent implementation of the same semantics, since the
two surfaces share no transport to unify over.

**Approval relay, not a bypass, is the default** — the one place this feature adds a genuinely
new decision rather than reusing an old one; see the sixth invariant override below.

`send_telegram_message` (`planner/tools.ts`) is the one tool that reaches a human directly
rather than another PocketAgent subsystem or a third-party API. It is `readOnly: false` even
though `web_search`/`url_fetch` (also outbound HTTP) are not, because a message landing in a
stranger's Telegram client is exactly the consequential action the approval gate exists for —
gated like `send_instruction`/`exec_command`, unconditionally, even from a chat whose own
inbound messages are approval-exempt (`skipToolApprovals`): "this chat may talk to the agent"
and "this agent may message anyone" are different grants. It can only address an id already
present in `telegram_links` — never an arbitrary id typed into the argument — the same posture
`exec_command`'s own input validation takes.

`list_telegram_links` (read-only, exempt from the gate) is what a turn calls first to learn
which ids exist — added after a live bug report: the first cut of `send_telegram_message`'s own
description pointed the model at `list_workspaces` to "discover" a paired id, which has nothing
to do with Telegram at all, and the model dutifully called it, found nothing relevant, and gave
up rather than ever attempting `send_telegram_message` itself (whose own refusal message would
have listed every paired id). A tool-description bug like that cannot be caught by a unit test
that only exercises `execute()` with a known-good id; the fix is a real tool for the model to
call, not a better sentence, and `planner-tools.test.ts` now pins the description to the tool
name it actually points at so the two cannot drift apart silently again.

**Replies are rich text, and a formatting bug may lose the formatting but never the message**
(PA-105). Telegram renders formatting only when `sendMessage` is given a `parse_mode`, and its
subset has no headings, tables or real lists. `telegram/format.ts` converts the model's
Markdown into Telegram's **HTML** subset rather than MarkdownV2, because MarkdownV2 needs 18
characters escaped outside formatting and one missed `.` is a `400 can't parse entities` that
delivers nothing. HTML needs only `&`, `<` and `>`. The converter is an **emit-only allowlist**:
every run of source text is escaped before any tag exists, the only tags in the output are the
ones it writes (`b i s code pre a blockquote`), and `href` is written only for `http(s)`. That is
why it is hand-rolled rather than `marked`. Rendering everything and then sanitising back down
is the posture it exists to avoid, since a webhook-driven chat can carry Jira text. Headings
become `<b>`, lists become a literal `•`/`1.`, and tables become an aligned `<pre>`. Two
decisions carry the rest:

- **Split the Markdown, then convert each piece.** Every tag opens and closes in one call, so
  the output is balanced by construction, and `splitMarkdownForTelegram` cuts on block
  boundaries. It never cuts inside a fence (an oversized one becomes several complete fences
  with the same language), repeats a table's header on every piece, and measures a piece by the
  *larger* of its raw length (what the fallback sends) and its converted visible length (what
  Telegram counts). A padded table can outgrow its source. The old code sliced raw text every
  3800 characters, straight through fences and words.
- **`send.ts` is the only formatted sender.** A 400 `can't parse entities` resends *that
  chunk's original Markdown* as plain text, with the inline keyboard kept, and logs Telegram's
  description (never the message text). Any other failure is not formatting's fault, would fail
  the same way again, and propagates as before. Assistant `text`, approval prompts (the title
  in `<b>`, the tool input in an escaped `<pre>`, which the prompt did not show at all before)
  and `send_telegram_message` all go through it. The last was a single unsplit call, so any
  message over 4096 characters was rejected. Notices, `Error:` lines and slash-command replies
  stay plain (`sendPlainText`). There is no setting: the fallback is what makes always-on safe.

## Invariants

- **A queued Pocket Agent message never answers an approval, and only a person can queue one**
  (PA-122). A message sent while a turn is parked waits behind the approval and is delivered
  only after a human answers it; nothing about queueing resolves, denies or dismisses one, and
  there is still no timeout. `POST …/messages` keeps answering 409 for a busy chat, so no
  unattended trigger (cron, webhook, MCP) can steer a turn — only the web chat and a paired
  Telegram chat use the queue. Asserted in `apps/server/tests/planner-pa122.test.ts`.
- **A Pocket Agent's skill reaches a project tree only by a human's explicit export** (PA-55).
  No planner tool and no MCP tool exports a skill (asserted in `planner-skills.test.ts`), so the
  model's only way into a project is still `write_file` behind the approval gate. The export
  route copies regular files only, never through a symlink at either end. It writes nothing on a
  collision without a confirmed overwrite, and its audit line carries ids and paths, never the
  skill's body.
