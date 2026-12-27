# Approvals and permission overrides

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

## Invariants

- **Never answer a prompt for the user, unless they explicitly said so.** `permissionMode`
  stays `default` and `canUseTool` routes every call to the browser *by default*, and there
  is deliberately **no timeout** on a pending approval — an unanswered one must never decay
  into an allow. The one exception is `CreateSessionRequest.skipPermissions`, a per-session,
  off-by-default opt-in (`structured-session.ts` sets the SDK's `bypassPermissions` mode;
  `claude.ts` adds `--dangerously-skip-permissions` for the terminal transport). It must stay
  opt-in — never the default — and a session running with it must say so persistently in the
  UI (`SessionInfo.skipPermissionsEnabled`), not just at the moment it was created. There are
  exactly **two** documented overrides of the "never the default" half of that rule, both
  below (the global switch, and scheduled jobs); adding a third needs the same treatment
  rather than a quiet default flip.
- **The global skip-permissions switch is the one deliberate, operator-level override of the
  invariant above.** `POCKETAGENT_GLOBAL_SKIP_PERMISSIONS` seeds it at boot; the database
  (`settings.global_skip_permissions`, via `SessionManager.setGlobalSkipPermissions`) wins after
  that, toggleable at runtime over `PATCH /api/settings`. It is off by default and was added
  only because a specific operator asked for it with full knowledge of what it removes — it is
  not a pattern to reach for casually elsewhere. On: every new session (either transport) starts
  bypassed, and every currently *running structured* session is flipped live via the SDK's
  `setPermissionMode`, draining anything already parked waiting for a human. What it does **not**
  do: reach a terminal session already running — `--dangerously-skip-permissions` is fixed in
  argv at spawn, and `terminal/classifier.ts` must still never gain an answerable approval
  channel to fake a live toggle. `SessionInfo.skipPermissionsEnabled` for a structured session
  ORs in `StructuredSession.globalBypassActive` so the badge reflects live reality; `spec` itself
  is never mutated, so history and persistence still record what a session was actually created
  with.
- **A scheduled job is the second override, and the only place a skip-permissions *default* is
  on.** `CreateCronJobRequest.skipPermissions` defaults to `true` (`cron_jobs.skip_permissions`
  likewise) because a cron job is unattended by definition: there is nobody at 3am to answer an
  approval, so a job created the usual way would park on its first tool call and never finish.
  What is *not* relaxed is the half that matters — with the toggle off, a run that hits an
  approval waits **forever** (no timeout is added anywhere) and pushes a notification; an
  unanswered approval still never decays into an allow. Because the default is inverted, two
  things are mandatory and asserted in `apps/server/tests/cron.test.ts`: the editor shows a
  visible warning whenever it is on, and `CronJob.skipPermissionsEnabled` is surfaced
  persistently on the job row, the list, and every run — never only at creation. A job must
  never touch the global switch or leak its bypass into interactive sessions; it only ever sets
  `CreateSessionInput.skipPermissions` for its own run.
- **An inbound webhook is the third override of the skip-permissions rule, and it is the one
  that goes the other way.** `CreateWebhookRequest.skipPermissions` defaults to **`false`**,
  unlike a scheduled job's `true`. Cron's rationale has two halves — nobody is awake at 3am,
  which transfers, and *the operator wrote the prompt*, which does not: a webhook's prompt is
  built partly from text a stranger typed into a Jira ticket, and in a Service Desk project
  that stranger can be an anonymous customer. Inheriting the inversion would be exactly the
  quiet default flip the first invariant forbids, on the one path where the prompt is not
  ours. What *is* inherited is the disclosure discipline: the editor warns more strongly than
  cron's does, `Webhook.skipPermissionsEnabled` is surfaced on the list row, the project-tree
  row and **every delivery**, and the value is copied onto the delivery row at delivery time so
  turning the toggle off later does not retroactively make last week's bypassed deliveries look
  supervised. Asserted in `apps/server/tests/webhooks.test.ts`.
- **The planner's tool-approval gate is the fourth override of the skip-permissions rule, and
  the first with per-tool, per-workspace-or-global granularity.** Every other override (the
  global switch, cron, webhooks) is all-or-nothing per session; a planner decision can instead
  be remembered for one tool in one workspace, or for one tool everywhere, in
  `planner_tool_approvals` — persistence none of the earlier three needed, because none of them
  had more than one kind of approval to ask about. The chat's transport is one-way — an SSE
  response stream down to the browser, no channel back up except a fresh request — so an
  unremembered mutating tool call cannot be answered mid-request the way
  `StructuredSession.requestPermission` answers one over a genuinely bidirectional WebSocket;
  `PlannerChatService` instead *pauses* the turn (yields a `permission_request` event and ends
  that leg of the stream) and a separate `POST /api/planner/chats/:id/approvals/:approvalId`
  resumes it. The invariant holds exactly the
  same way: nothing runs, and nothing decays into an allow, until that second request arrives —
  there is no timeout in this path either. Read-only tools (`list_workspaces`, `list_sessions`,
  `read_session_output`, `read_file`) are exempt from the gate entirely, a deliberate product
  decision (not a default assumed lightly) recorded against PA-6. `plannerYoloEnabled` is this
  override's own "skip everything" switch, checked live on every call — same "read the flag
  fresh" discipline `SessionManager.setGlobalSkipPermissions` uses — and it wins over even a
  remembered *deny*, but never writes one itself: turning it back off must not retroactively make
  every bypassed call while it was on look individually reviewed, the same reasoning that keeps
  cron's/webhooks' inverted defaults from quietly becoming the norm elsewhere.
- **`PlannerChat.skipToolApprovalsEnabled` is the fifth override, and the narrowest one yet**
  (PA-10). It pre-approves the mutating tool calls of **one chat**, because that chat was created
  by an unattended trigger — an inbound webhook, or (PA-53) a Telegram pairing an operator has
  explicitly opted in — whose own skip-permissions decision was already made. It is not a new
  decision, it is the existing one reaching the planner's gate: a webhook (or Telegram pairing)
  with the toggle *off* still parks its pocket turn on the first mutating call and waits
  **forever** for a human to answer, with no timeout added anywhere, which is exactly cron's own
  "unattended run waits forever" behaviour. Three things keep it from widening. It lives on the
  chat row rather than being threaded through a turn, because it has to survive an approval
  pause, a restart and a `per-issue` webhook reusing the chat — but that row can only be written
  by the server: `CreatePlannerChatRequest` has **no such field**, so no browser can mint a
  pre-approved chat, and `apps/server/tests/webhooks-pocket.test.ts` asserts that a client asking
  for one is ignored. It short-circuits *before* the remembered-decision lookup and, like yolo,
  **never writes one** — turning the toggle off later must not leave the tool looking
  individually approved for everyone. And it is disclosed persistently: `PlannerChatPage`
  renders a standing callout on every visit, per the first invariant's "not just at the moment it
  was created" (Telegram's own disclosure is the pairing row's persistent "skip approvals" state
  in Settings, per the sixth override below).
- **Telegram approval relay is the sixth override, and it goes the other way from webhook's
  default** (PA-53). A webhook chat is unattended *by definition* — nobody is watching to answer
  an approval, so its own override (above) defaults toward not asking. A Telegram-paired chat has
  exactly the human it's paired to, present the whole time it's talking to the agent — the
  premise of "just like web UI" the ticket asked for — so inheriting the webhook default would be
  exactly the quiet default flip the first invariant forbids, on a channel where a human genuinely
  is there to answer. `telegram_links.skip_tool_approvals` therefore defaults to **off**, and a
  `permission_request` instead becomes a real inline-keyboard message
  (`TelegramBridge.sendApprovalPrompt`) offering the same four choices the web UI's own card does;
  a `callback_query` reply resolves it through the identical `PlannerChatService.resolveApproval`
  path a browser's `POST .../approvals/:id` would use — no timeout, same as every other approval
  in this app. The per-pairing opt-in is explicit, off by default, and surfaced persistently on
  the pairing row in Settings — an operator who deliberately wants one paired id to run
  unattended sets it there, and it reuses the *fifth* override's own field/mechanism
  (`PlannerChat.skipToolApprovalsEnabled`) rather than inventing a second one.
- **`doc_workspaces.auto_approve_edits` is the seventh override of the approval rule, and it is
  scoped to editing and media mutations inside one document workspace/vault and gated on its version
  store** (PA-143). Off by default (`0` in `doc_workspaces`, `false` in `CreateDocWorkspaceRequest`),
  it pre-approves workspace-contained file/document/sheet mutations (`write_file`, `edit_file`,
  `mkdir`, `rmdir`, `rename_file`, `delete_file`, `sheet_edit`, `doc_edit`, `create_sheet`,
  `create_doc`, `export_pdf`), Notes vault ink/annotation mutations (`place_stickers`,
  `add_notebook_text_box`, `create_note_annotation`, strictly verified against the attached Notes
  vault and non-protected vault path), and sticker/image tools (`generate_sticker`, `generate_image`,
  `edit_image`, with `generate_image`/`edit_image` constrained to workspace-contained inputs and
  `artifacts/` output) in a chat attached to that workspace, and **only while the workspace's
  version store is available** (`isVersionStoreAvailable` — enabling the toggle while
  `<dataDir>/doc-workspaces/<id>/versions/` is unavailable is refused with 400, and `gateToolCall`
  re-checks both the column and version-store health live on every tool call so turning it off or
  losing the store tightens immediately with no restart). Every auto-approved file, notebook, and
  annotation mutation still runs optimistic concurrency (`baseVersion`), stores pre- and post-change
  content-addressed blobs, and records a `doc_file_versions` row so the turn's `"Undo this turn"`
  chip and History restore can revert it. Like `plannerYoloEnabled` and `skipToolApprovalsEnabled`,
  it short-circuits before the remembered-decision table and **never writes a
  `planner_tool_approvals` row**; when off (or outside an opted-in workspace), `place_stickers`,
  `add_notebook_text_box`, and `generate_sticker` still require per-call approval
  (`rememberScopes: []`). It never covers `bash`/`exec_command`, `send_instruction`,
  `send_telegram_message`, Fleet dispatch, MCP tools, settings tools, or any path or vault that
  resolves outside the attached document workspace (`mkdir` must have every path inside the
  workspace); and it is disclosed persistently in the workspace header, the Workspace panel, and on
  `PlannerChat.docWorkspaceAutoApproveEdits`. Asserted in `apps/server/tests/doc-workspaces.test.ts`,
  `apps/server/tests/note-annotations-tools.test.ts`, `apps/server/tests/ink-notebooks-2.test.ts`,
  `apps/server/tests/ink-notebooks-4.test.ts`, and `apps/server/tests/ideogram-image-edit.test.ts`.
- **`webhookDispatchSkipApprovals` is the eighth override, and it belongs to the *target*
  machine** (PA-171). A webhook run another server routes here through the Hub may start with
  approvals skipped only while this host's own switch is on. It lives in `settings` like the
  global switch, is off by default, and is read fresh on every dispatched start.
  - **Off is the default, and it means "follow this host".** The run obeys this host's own gate,
    plus its global skip-permissions switch if that is on. The source webhook's `skipPermissions`
    never crosses: a source that decided would let any machine that can send webhooks switch off
    approvals on another.
  - **Three things must all hold.** The Hub states the run is a webhook run
    (`MCP_DISPATCH_ORIGIN_META_KEY` in the call's `_meta`, written by the Hub only for a call on a
    `webhook`-kind token, from its own routing row). The principal carrying it is one a Hub stands
    behind (`mcp_client_tokens.minted_by_hub_id`, or a hub credential), and `dispatchOriginOf`
    ignores the key from anyone else. And the switch is on.
  - **It is not a tool input,** so "no MCP tool input carries `skipPermissions`" still holds, and
    the Fleet coordinator's and ordinary client tokens' dispatches are never covered.
  - **Only a person or the operator's Hub can set it.** `PATCH /api/settings` refuses it from an
    MCP principal, and the planner's `update_settings` refuses it outright.
  - **It is disclosed and recorded.** Each bypass is logged at `warn` naming the source host. The
    session's own `skipPermissionsEnabled` badge shows on every visit, and a Pocket Agent chat gets
    `skipToolApprovalsEnabled`. The source's delivery row records what the target reported.
  - **A dispatch token minted before PA-171 has no hub provenance** (`mintedByHub` false on the
    backend's token list), so the origin is ignored from it. Saving webhook routing on the Hub
    replaces exactly such tokens on the allowed targets (`FleetService.ensureDispatchProvenance`),
    and keeps current ones, because re-minting resets the per-client cap and ownership of work
    already started there. Asserted in `apps/server/tests/webhook-dispatch-approvals.test.ts` and
    `apps/hub/tests/hub-webhook-routing.test.ts`.
