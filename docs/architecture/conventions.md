# Conventions

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

## Conventions

- ESM throughout; relative imports carry the `.js` extension even in `.ts` sources.
- Comments explain *why*, especially where behaviour looks arbitrary — most of them record
  something that was verified empirically or that broke once. Match that density; do not
  narrate what the code already says.
- Frontend state is hand-rolled React (hash routing, no router or state library) and plain
  CSS in `apps/web/src/styles.css`. Keep it that way unless there is a real reason.
- **Under `pages/` and `components/`, `api` comes from `useHostApi()` or not at all** (PA-67).
  The module-level `api` client is bound to the host that served the bundle, so importing it in a
  host-scoped surface silently reads and writes the wrong machine as soon as a second host is
  registered — and it typechecks, lints, and behaves correctly in every single-host deployment,
  which is every deployment until it isn't. `hosts/host-scoping.test.ts` enforces it by grepping
  the source, with an allowlist that has to carry a reason; `LoginPage` is on it because
  authenticating is per *origin*, which with a Hub in front is the Hub. Sockets take the same
  endpoint through `useHostEndpoint()`, and endpoints are interned (`hostEndpoint`) because their
  identity is a React dependency — a fresh object per status poll would reopen every live socket
  every 30 seconds.
- **Nothing reads `window.location` to reach the API or the WebSocket** (PA-60). Host identity
  is a `HostEndpoint`, so a request goes through `api`/`createApiClient` and a socket takes its
  endpoint from its options. The socket URL is deliberately *relative* (`<basePath>/api/ws`) so
  the browser derives origin and `ws:`/`wss:` itself, exactly as it already does for `fetch` —
  one rule for both transports instead of a hand-rolled scheme map that can disagree with the
  page. The remaining `window.location.origin` reads are `SecretReveal.tsx` and, by the same
  reasoning, `McpClientsSection.tsx` (PA-118's `/mcp` URL for a client config) and
  `FleetAgentCard.tsx` (PA-134's prefill for the Hub address a coordinator dials, labelled as the
  browser's and editable) and `HubMcpClientsCard.tsx` (PA-169's prefill for the Hub address a
  coding agent dials, likewise) and `HubWebhookRoutingCard.tsx` (PA-171's prefill for the Hub
  address a source backend dispatches webhook runs through, likewise). `SecretReveal.tsx` composes a
  webhook's *delivery* URL for a human to paste into Jira; the server deliberately has no notion
  of its own external origin, so that one stays — but it is only valid for the host that served
  the bundle. For any host reached through a path prefix, this origin is the *gateway's*, and a
  Hub is forbidden from proxying `/api/hooks/*` at all, so composing a URL from it would be both
  wrong and an invitation to try the one route that must stay unroutable. The panel says so and
  asks for that backend's address instead, remembering it per host (PA-67).
- **Two layouts, chosen by `matchMedia` in `hooks/useMediaQuery.ts` — never by user-agent
  sniffing.** `(min-width: 900px) and (pointer: fine)` gets `DesktopShell` (sidebar plus
  session pane); everything else gets the single-column phone pages. The list itself lives
  in `components/ProjectList.tsx` and is shared, so the two layouts cannot drift on rules
  like "tapping a finished chat resumes it as a branch". The same goes for the other two
  home-screen categories (`PocketAgentsSection`, `ShellSection`) and their order — both
  layouts render the same three components in the same sequence, and a category added to
  one but not the other is a bug. A **host** is a grouping level *above* those three, never a
  fourth category and never a badge on a row (PA-67): the desktop expresses the switcher as a
  rail and the phone as a sheet — different chrome, deliberately — but both render the same
  `HostGroup` around the same three shared components. The host rail is chrome rather than a
  category, so the "both layouts render the same three categories" rule is unaffected. The one
  place a host *is* shown per row is the desktop tab strip, and only while two hosts have tabs open,
  because two machines can have identically-titled chats side by side.
- **The theme is light, and `color-scheme` is pinned to it.** Everything reads from the
  token block at the top of `styles.css`; adding a raw hex outside it is how the palette
  rots. The one dark surface is the terminal (`--console`), because ANSI palettes are drawn
  for dark backgrounds.
- Icons are inline SVG in `components/Icon.tsx`, 24px grid, 1.7 stroke, `currentColor`. Add
  to that set rather than reaching for a text glyph or an icon font. `speaker` is the agent's
  *output*, deliberately a different silhouette from `mic` and `live-listen`, which are both
  input — a voice UI where "it spoke" looks like "the mic is on" is the one confusion to avoid.
- **Web component tests (`.test.tsx`) run in Node without jsdom or testing-library.** The web
  project uses `environment: 'node'` so pure logic stays tested directly and full browser
  interaction stays in the demo scripts. Use `.test.tsx` with `react-dom/server`
  (`renderToStaticMarkup`) or focused render/hook-lifecycle checks whenever a bug lives in *what
  gets rendered* (disclosures, safety badges, queued/status labels) or in React hook-dependency
  stability (such as preventing `useEffect` remounts on poll ticks) and would be invisible to pure
  helper unit tests; stub DOM-only libraries like DOMPurify where needed. `vitest.config.ts`'s web
  `include` covers `.test.tsx` so JSX test files always execute in CI.
- **`navigator.clipboard` is not available here.** It needs a secure context, and this app
  is normally reached over plain HTTP on a LAN or tailnet address. `agent/clipboard.ts`
  falls back to a throwaway textarea plus `execCommand('copy')`; anything that copies must
  go through it. The same caveat applies to any other secure-context-only API.
- **`--console` is the one dark surface in a light app, so anything using it as a background
  must also set `color: var(--console-text)`** — inheriting the body colour renders
  dark-on-dark, which is exactly how the code blocks broke once.
- The home screen carries no metadata per row on purpose — a chat is its title and its status
  dot (PA-165: running, waiting for approval, unread, or live-and-idle). Structure comes from
  weight and whitespace, not borders and badges.
- `eslint.config.js` scopes browser globals to the Playwright demo scripts by filename — add
  new browser-driving scripts to that list.
