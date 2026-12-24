# Live browser and desktop control

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### The live browser view (PA-178)

The `all` image ships a headless Chromium for `playwright-cli`, and an agent sometimes stops where
only a person can act: a sign-in, MFA, a CAPTCHA, a consent screen. The live browser view lets that
person see the browser and drive it from a phone or a desktop, then hand it back with the session
still signed in. `apps/server/src/browser/` holds the server half, `routes/browser.ts` its routes,
`packages/protocol/src/browser.ts` the frame protocol, and `pages/BrowserPage.tsx` the viewer.

**The server owns the browser, because a login only helps in the browser the agent uses.**
`BrowserService` runs one Chromium per *scope* (one per added project folder, one per Pocket Agent)
with a persistent profile, started on first use (a viewer opening it, `browser_endpoint`, a
handoff) and stopped once nobody has used it for `POCKETAGENT_BROWSER_IDLE_MINUTES` (15; 0 =
never), never while a handoff waits. Agents attach with `playwright-cli attach --cdp=<url>`. A
browser an agent opens itself with `playwright-cli open` does not carry these logins (out of
scope, and said so in the tool's description). Three things carry the design:
- **The id is the scope, keyed off the registries that exist.** `project-<sha256(root)[:16]>` for
  the *added* folder containing a cwd (so worktrees and subdirectories share one login) and
  `pocket-<workspaceId>`. No table: a list is derived from the two registries plus what is
  running, and an id that names neither is refused, never treated as a path. Removing a folder or
  a Pocket Agent leaves its profile until someone clears it.
- **Chromium is launched directly, not through `playwright-core`.** The image installs the revision
  `@playwright/cli`'s *bundled* playwright-core expects; a second copy here would want its own, and
  the two pins drifting would break the feature with no code change. The server finds the binary
  in a closed list of Playwright layouts under `PLAYWRIGHT_BROWSERS_PATH`, builds the whole argv
  (`buildChromiumArgs`, pinned by a test), reads the `DevTools listening on ws://127.0.0.1:…` line,
  and speaks raw CDP over `ws` (`browser/cdp.ts`).
- **Every launch flag was needed by a measured case** (the Phase 0 spike on the `all` image). With
  no `--enable-automation`, `navigator.webdriver` is still true under `--remote-debugging-port`, and
  the UA and `Sec-CH-UA` say `HeadlessChrome`. Google's sign-in refused that at the *email* step
  ("This browser or app may not be secure") until both `--disable-blink-features=AutomationControlled`
  and a launch-time `--user-agent` were set; either alone was still refused. The UA is a launch
  flag rather than a per-session override so the agent's own sessions get it. Xvfb was not needed.
  The renderer sandbox is probed once: a container without unprivileged user namespaces aborts
  with "No usable sandbox!", so the browser then runs with `--no-sandbox`, as Playwright (and so
  every agent's `playwright-cli`) already does, and the viewer says so.
  `--force-device-scale-factor=2` (`BROWSER_RENDER_SCALE`) came later, from a blurry phone view:
  headless screencast frames come at the view's *CSS* size whatever the override's scale says
  (390×700 at dsf 3, measured), so a phone stretched a 1× image. Forced, frames are 2× and
  `maxWidth`/`maxHeight` scale them back for a 1× desktop; agents see `devicePixelRatio` 2.

**Stopping is `Browser.close`, never a signal first.** The spike found a SIGTERM loses a login made
in the last ~30 s (Chromium flushes cookies on its own schedule) while `Browser.close` keeps it, so
`stop()` closes, waits, and SIGKILLs the process group only as a fallback, and the server's
`onClose` closes every browser before the session manager. A crash within ~30 s of a sign-in still
loses it — a known limitation.

**The viewer is its own WebSocket, `/api/browser/:id/ws`, with its own `BROWSER_PROTOCOL_VERSION`.**
New frames on `/api/ws` would have meant a `PROTOCOL_VERSION` bump for a feature an old bundle
never shows. Under `/api/`, the one `onRequest` gate covers it and a Hub's `/h/<id>/api/**` splice
carries it with no Hub code (the PA-73 push relay already rewrites any `/#/…` link). Each viewer
attaches its *own* flattened CDP session to the selected tab, which is what scopes its
phone-shaped viewport override (`Emulation.setDeviceMetricsOverride`): when it detaches, Chromium
drops the override. What the spike and the demo measured, each a comment where it bites:
- **Frames are latest-wins.** A delayed ack does not cap the rate (Chrome keeps several frames in
  flight: 30 fps, ~530 KB/s); so every frame is acked at once, only the newest is kept, and it is
  sent at most every 100 ms and not while the socket is draining. About 18 KB a frame at 1× q60
  (now 2× q70, a few times that), 0 on a static page, and nothing at all unless the viewer says `visible` (page visibility and the
  desktop tab's `active`).
- **Input is sent without awaiting its reply.** `Input.dispatchMouseEvent` does not return while a
  `confirm()` the click opened is showing, so awaiting it in the connection's ordered chain held
  the person's own "OK" behind it. Commands still go out on one socket in order.
- **A frame is a `data:` URL.** `img-src 'self' data:` blocks `blob:`, and a blocked image still
  has a box, so taps mapped from it landed while the person saw nothing.
- **A tap is mapped through the page's zoom.** The frame is the viewport in device-independent
  px, but `Input.dispatchMouseEvent` hit-tests in *layout* CSS px, and they differ by
  `pageScaleFactor`. Found on a real phone: Google serves its desktop page to this browser's
  desktop user agent, a portrait viewer lays it out at 980 px zoomed to ~0.4, and every tap
  landed at 40% of where the finger was (the search box could not be tapped; the demo's own
  `width=device-width` pages have a factor of 1). `framePointToPage` divides by it. Wheel deltas
  are already in screen px (measured: 100 scrolled 100 on screen at 0.4), so drag-scroll is not
  scaled. `pnpm demo:browser-view` taps a field on a zoomed-out page to keep it so.
- **A security-key prompt must not freeze the page.** While `navigator.credentials.get()` waits,
  Chromium shows its own tab-modal WebAuthn dialog — invisible headless — and drops every input
  event to the tab: on a real Google sign-in "Try another way" could not be clicked
  (`Input.dispatchMouseEvent` answered, the page saw no mousedown). `guardWebAuthn` attaches a
  dedicated session to every page as it appears and sends `WebAuthn.enable({ enableUI: false })`,
  so there is no dialog and the request just waits (no virtual authenticator, so nothing is ever
  signed). Measured: enabling does not free a request already pending, and the effect lasts only
  as long as the session that enabled it — hence per page and at creation, not the viewer's. A
  person still cannot use a real security key or passkey through the viewer (it is bound to the
  site's origin); they pick another method.
- **Dialogs reach the viewer, and only a person answers them.** An attached Playwright client
  auto-dismisses any dialog it has no handler for, so an agent attached at that moment answers
  first (a known limitation).
- **The URL bar opens `http(s)` only**, in the schema and again in the handler; `file://` stays an
  agent capability. Navigation nobody in the viewer asked for shows "the agent is also controlling
  this browser". There is no locking.
- **The address bar is an omnibox, not a text box.** `resolveOmnibox` (`agent/browser-input.ts`):
  words become a Google search, `localhost`/an IP/a `.local` name/any `name:port` gets `http://`,
  a domain gets `https://` (`localhost:3000` used to parse as the scheme `localhost:`). Suggestions
  are the profile's own Chromium history, agent visits included (`GET /api/browsers/:id/suggest`,
  `browser/history.ts`): Chromium holds `Default/History` with an exclusive lock (measured: "database
  is locked"), so the file and its WAL are copied to a private temp dir at most every 5 s and the
  copy is read; a visit lands within ~5 s. A torn copy means no suggestions, never an error.
- **On a phone the remote page owns the finger, and the keyboard follows its focus.** Native
  non-passive `touchstart`/`touchmove`/`touchend` listeners on the frame `preventDefault` (React's
  are passive): otherwise iOS pans the viewer page while its keyboard is up and the pointer is
  cancelled, so no scroll reached the page. The surface is focusable only for a mouse, because
  a focusable surface took focus from the keyboard's textarea on every tap and closed the keyboard
  under the field being typed into. After a tap the server asks the page whether its focused element
  takes typing (`Runtime.evaluate`, never `Runtime.enable`, through open shadow roots; a focused
  iframe counts) and sends `editable`. Within 2 s of a tap, and only if none of the viewer's own
  fields has focus, the phone raises its keyboard; iOS refuses a focus outside the gesture, so a
  "Type" button is the fallback. A resize that makes the view *shorter* (a keyboard opening) scrolls
  the field to the centre; growing back does not, so it never undoes a scroll. While typing the
  viewer drops its header, tabs and footer, and follows `visualViewport` (iOS shrinks only that).
  `editable` is a new server frame an older viewer ignores, so `BROWSER_PROTOCOL_VERSION` stays 1.

**The handoff is an approval-shaped pause, with no approval in it.** `request_browser_help(reason,
url?)` is a planner tool that is `readOnly` (it asks; it acts on nothing) and is intercepted in
`processToolCalls`: it ensures the browser, opens `url` in a tab the viewer then starts on
(`openForHandoff`), holds the scope against the idle sweep, and parks the turn as a third
`pendingTurns` variant (`PendingBrowserHelp`) carrying a planner turn's continuation. Living in
that map is the point: the drain check, `busy`, the amber status dot, interrupt and chat deletion
all cover it unchanged, and there is no timeout. `resolveApproval` refuses it; Done/Cancel goes
through `resolveBrowserHelp`, from the chat's card (SSE) or the viewer
(`POST /api/browsers/:id/help/:helpId`, which drives the rest of the turn itself), and resumes the
turn with the page the person left or with a refusal. It is pushed for *every* chat, not only
MCP-started ones, deep-linked to `#/browser/<id>`, because the person is rarely looking at the
browser when an agent hits a login; Telegram gets a sentence saying where to go. `list_pending_approvals`
and `get_attention_snapshot` list it read-only. `browser_endpoint` (read-only) is a Pocket Agent's
way in, starting the browser if needed. Both tools are offered only where a shared browser can
exist, and the base prompt names them only then.

**Two ways in besides a chat's header button.** "Browsers…" in the host menu opens `#/browsers`
(`BrowsersPage`): every scope's browser with its state, and Open/Stop/Clear data. On the desktop
the viewer is its **own tab** (`b:<hostId>:<browserId>`, persisted like a chat's), not a pane that
replaces the workspace, so it keeps its place in the strip; the list shares the admin tab. A hidden
tab passes `active: false`, which stops the screencast like a hidden page does. A project folder's
and a Pocket Agent's "…" menu has "Open browser", and a running browser (or one an agent waits on)
is a **Browser** row in the tree under its folder or agent: the globe with a status dot (green
running, amber waiting for a person). `GET /api/projects` carries each folder's `browserId` and the
`browsers` worth a row — for a person only; an MCP principal (`list_projects`) gets neither.

**A coding agent has no new channel (PA-178), plus the first-class browser toolset and opt-in Browser MCP (PA-277).**
A session started while its project's browser runs gets `PA_BROWSER_CDP_URL` in its environment
(outside `POCKETAGENT_*`, which is stripped); one started before does not (env is fixed at spawn —
a known limitation), and its header's "Browser" button is how the person gets there. The terminal
classifier stays hint-only.

On top of the same shared PA-178 Chromium, `BrowserController` (`apps/server/src/browser/controller.ts`)
exposes a platform-independent, raw-CDP (no `playwright-core`) toolset — `browser_list_tabs`,
`browser_switch_tab`, `browser_snapshot`, `browser_screenshot`, `browser_navigate`, `browser_click`,
and `browser_type` — to both agent surfaces:
- **Pocket Agents (planner tools).** Read-only tools (`browser_list_tabs`, `browser_switch_tab`,
  `browser_snapshot`, `browser_screenshot`) skip the approval gate; mutating actions
  (`browser_navigate`, `browser_click`, `browser_type`) go through `approval.ts`. Offered only where
  a shared browser can exist.
- **Coding agents (opt-in Browser MCP, mirroring Fleet MCP PA-169 and Notes MCP PA-192).**
  `CreateSessionRequest.attachBrowserMcp` (off by default, Composer Advanced checkbox, structured
  Claude-family sessions only, refused `403` for MCP principals, `400` for terminal/non-Claude,
  `409` when Chromium is absent) attaches an in-memory `mcpServers['pocketagent-browser']` entry
  backed by `BrowserMcpAttachRegistry` (`apps/server/src/mcp-server/browser-attach.ts`, ephemeral
  `pab_…` token hashed in RAM, bound to one `(sessionId, browserId)`, revoked immediately on session
  exit/kill/shutdown, never in child `env` or SQLite) and `BrowserMcpServerService`
  (`apps/server/src/mcp-server/browser-server.ts`) at **`/mcp/browser`** (`BROWSER_MCP_SERVER_PATH`).
  Disclosed on every visit via `SessionInfo.browserMcpAttached` (`TopbarDisclosureBadge` `"Browser MCP"`
  in `AgentPane`). Tool calls in Claude structured sessions flow through `StructuredSession.canUseTool`
  (`requestPermission`).
- **Principal & safety invariants.** `/mcp/browser` is direct-loopback-only (`isDirectLoopbackRequest`
  in `apps/server/src/mcp-server/loopback.ts`, shared with `/mcp/desktop`: checks
  `request.socket.remoteAddress` against `127.0.0.0/8`, `::1`, `::ffff:127.x` — never `request.ip` —
  and refuses any `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, or `Forwarded` header even when
  `POCKETAGENT_TRUST_PROXY=true`, `403` otherwise), outside `/api/` (never proxied by a Hub), accepts
  only `pab_` tokens (refusing cookies, `pam_`, `pan_`, `pah_`, and in-process `InternalApiClient`),
  and `MCP_TOOLS` on `/mcp` keeps zero browser tools. Navigation is `http(s)` only; snapshots assign
  short refs (`e1`, `e2`, …) invalidated on navigation, redact password values, wrap untrusted page
  content in `wrapUntrustedFileFence`, and cap tree depth (12), elements (200), page text (24 KB),
  typed text (4 KB), and JPEG screenshots (1280×1280, 512 KB). Typing into `input[type=password]` or
  `autocomplete="*-password"` is refused (pointing the agent to `request_browser_help`). Every tool
  action brackets itself with `BrowserService.beginAgentControl`, emitting backward-compatible
  `agent-control` frames (`BROWSER_PROTOCOL_VERSION` stays 1) so live viewers show "The agent is
  controlling this browser" while a tool acts and clear it after a short cooldown. Nothing logs
  typed text, page text, or screenshot bytes, and Pocket Agent transcripts redact `browser_type`
  text and keep `browser_screenshot` images turn-ephemeral in memory (never written to
  `.transcripts/*.jsonl`).

### Windows desktop helper and cross-platform Desktop MCP (PA-278)

A small self-contained C# (.NET 8, `win-x64` single-file, `PerMonitorV2` + `longPathAware` +
`asInvoker` manifest) desktop helper under `helpers/windows-desktop/` (excluded from pnpm
workspaces, eslint, and vitest globs; built on Windows via `pwsh -File helpers/windows-desktop/build.ps1`,
never committed as a binary) implements the shared cross-platform contract in
`packages/protocol/src/desktop.ts` and `docs/desktop-helper-contract.md` (shared with macOS PA-279):
- **Interactive user session only & lazy stdio lifecycle.** `DesktopHelperService`
  (`apps/server/src/desktop/service.ts`) spawns the helper lazily on first use as a direct child of
  the user-session server (`windowsHide: true`, no shell, `buildChildEnv` stripping all
  `POCKETAGENT_*` variables) over NDJSON MCP JSON-RPC 2.0 on stdio, and stops it when the last
  attached coding session ends (or after idle timeout / disable / shutdown). Binary path comes only
  from boot-time `POCKETAGENT_DESKTOP_HELPER_BIN` or fixed build output locations — never from the
  browser.
- **Honest error boundaries (findings J, K, L).** Asserts `PerMonitorV2` at startup (`dpi_unaware`),
  checks WTS session state (`not_on_console` in session 0, `session_disconnected` pointing at PA-273
  Return to console), checks `OpenInputDesktop`/`GetThreadDesktop` name `"Default"` (`secure_desktop`
  for UAC / lock screen), checks target window token integrity level before `SendInput`
  (`target_elevated` for UIPI), and refuses/redacts UIA `IsPassword` controls (`password_field_refused`).
  Never auto-elevates and never handles UAC.
- **Two-layer opt-in & approval gating.** Off by default per host (`RuntimeSettings.desktopControlEnabled`,
  validated 400 on unsupported platforms or missing binary, refused 403 for MCP principals and in
  planner `update_settings`) and off by default per coding session (`CreateSessionRequest.attachDesktopMcp`,
  structured Claude-family sessions only, refused 403 for MCP principals, 400 for non-structured,
  409 when disabled/unavailable). Mirrors Browser MCP (PA-277): `DesktopMcpAttachRegistry` (`pad_`
  ephemeral in-memory tokens) + `DesktopMcpServerService` on loopback-only **`/mcp/desktop`**
  (`DESKTOP_MCP_SERVER_PATH`), disclosed persistently via `SessionInfo.desktopMcpAttached` (topbar
  disclosure badge + standing `"Desktop control"` indicator in `AgentPane`). Read-only tools
  (`desktop_screenshot`, `desktop_list_windows`, `desktop_ui_tree`, `desktop_ui_find`) skip the
  planner approval gate; mutating input tools (`desktop_click`, `desktop_move`, `desktop_scroll`,
  `desktop_type`, `desktop_key`, `desktop_ui_invoke`, `desktop_focus_window`) are gated behind
  `approval.ts` (Pocket Agents) and `canUseTool` (structured Claude sessions).
- **Capability reporting & no-logging/no-persistence invariant.** Optional `desktopControl` field on
  both `HostCapabilities` and `HostInfo` (`ready`, `not-installed`, `disabled`, `unsupported`,
  `secure-desktop`, `disconnected`, `not-on-console`, `permission_missing`, `unavailable`, plus
  `missingPermissions` on macOS), shown on Hub host cards and Settings. Neither the server nor the
  helper logs frames or typed text; Pocket Agent disk transcripts strip `desktop_screenshot` image
  bytes (kept in RAM for the active turn only) and redact `desktop_type`/`desktop_ui_invoke` typed
  text.

### macOS desktop helper and TCC permission surfacing (PA-279)

The macOS counterpart to `helpers/windows-desktop/` lives under `helpers/macos-desktop/` (Swift
Package, excluded from pnpm workspaces, eslint, and vitest globs; built on macOS via
`helpers/macos-desktop/build.sh` into gitignored `helpers/macos-desktop/dist/pocketagent-desktop-helper`)
and implements the exact same canonical MCP stdio tool surface and error contract (`packages/protocol/src/desktop.ts`,
`docs/desktop-helper-contract.md`):
- **GUI session via LaunchAgent:** Runs as a child of the server started by
  `scripts/macos/pocketagent-launchagent.sh` (`LimitLoadToSessionType=Aqua`), using ScreenCaptureKit
  (Retina-aware per-display screenshots via `SCScreenshotManager` on macOS 14+ / `SCStream` fallback
  on macOS 13), `CGEvent` (pointer & Unicode keyboard input), and Accessibility (`AXUIElement` tree
  inspection & pattern invocation, preferred over pixels).
- **TCC preflight, responsible process, `--keep-awake`, & `permission_missing` state:** Uses ONLY
  non-prompting preflight checks (`CGPreflightScreenCaptureAccess()`, `AXIsProcessTrusted()`) — never
  `CGRequestScreenCaptureAccess`, `AXIsProcessTrustedWithOptions` prompting, `tccutil`, AppleScript,
  or TCC database edits. Because the helper is spawned as a stdio child under the LaunchAgent, macOS
  attributes TCC grants to the responsible process launched by `launchd`. `pocketagent-launchagent.sh`
  always launches `node` directly in `ProgramArguments` (with `--keep-awake`, it sets
  `POCKETAGENT_KEEP_AWAKE=1` so `apps/server/src/macos/keep-awake.ts` spawns
  `/usr/bin/caffeinate -i -w <node pid>` as a child instead of wrapping `node`), keeping `node` as
  the responsible process in both modes; `resolveResponsibleBinaryPath` also walks parent PIDs up to
  PID 1 on darwin so any legacy `caffeinate`-wrapped plist is still reported honestly. Missing grants
  surface as distinct capability state `permission_missing` carrying `missingPermissions` (`id`,
  `label`, and exact `System Settings > Privacy & Security > Screen Recording` / `Accessibility`
  paths) and `responsibleBinary` (the `realpath`-resolved binary path — e.g. Homebrew's
  `Cellar/node/<ver>/bin/node` rather than `/opt/homebrew/bin/node`, so Homebrew Node upgrades
  require re-granting — noting the broad-grant trade-off that every process/script run by that binary
  inherits the grant) on `/api/capabilities`, `/api/hosts`, Hub host cards, and **Settings → Desktop
  Control**.
- **Code signing & macOS boundary errors:** `helpers/macos-desktop/build.sh` builds a universal
  (`arm64` + `x86_64`) release binary with embedded `Info.plist` (`com.pocketagent.desktophelper`)
  and hardened runtime (`--options runtime`), signing with `POCKETAGENT_CODESIGN_IDENTITY` (ad-hoc
  fallback prints a loud warning; signing the helper prepares for a future standalone `.app` bundle
  follow-up documented in `docs/desktop-helper-contract.md`, though under the current stdio-child
  model macOS TCC still evaluates against `node`). Refuses `AXSecureTextField` with
  `password_field_refused`, detects focused app synchronously via `kAXFocusedApplicationAttribute`,
  and detects/reports `screen_locked`, `login_window`, `secure_input_enabled`
  (`IsSecureEventInputEnabled()`), and `display_asleep` (`CGDisplayIsAsleep`).

## Invariants

- **The live browser view is a person's, and what it carries is terminal I/O** (PA-178).
  Screencast frames, input events and typed text are never logged or persisted: the route logs
  open/close with a browser id and the kind of principal, nothing else. The viewer and its REST
  routes accept a cookie session or a hub credential only: a `pam_` token is a 401 off `/mcp`, the
  Hub's `phm_` token is a 401 on `/h/**`, and an MCP tool's in-process call (`mcpPrincipal`) is
  refused by the routes themselves. No MCP tool, on a backend or the Hub, streams frames, sends
  input or answers a handoff, because a remote agent must never watch or drive a logged-in browser.
  The CDP endpoint binds `127.0.0.1`. The browser never supplies a CDP URL, executable or argv, and
  the URL bar opens `http(s)` only. Profiles live under the data root, outside every workspace root
  (re-checked on every launch), are created 0700, and are refused to the planner's file tools.
  `request_browser_help` parks with no timeout, and only a person's Done or Cancel resumes it.
  Asserted in `apps/server/tests/browser-service.test.ts`, `browser-viewer.test.ts`,
  `planner-browser-help.test.ts`, `apps/hub/tests/fleet-mcp-gate.test.ts` and
  `fleet-mcp-tools.test.ts`, and end to end by `pnpm demo:browser-view`.
