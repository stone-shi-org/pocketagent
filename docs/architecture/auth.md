# Login and code-server access

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Passkeys (WebAuthn login, PA-225)

WebAuthn passkeys sit beside the master token as a browser login method, without introducing a third-party
identity provider:

- **Library choice (`@simplewebauthn/server` + `@simplewebauthn/browser`):** Pure JavaScript/TypeScript
  with zero native addons (uses Node 22's built-in WebCrypto), keeping Docker builds and source checkouts
  free of additional native compilation. Shared server-side verification, challenge management, and
  origin/RP-ID enforcement live in `packages/node-kit/src/passkeys.ts` (`PasskeyService`,
  `PasskeyChallengeStore`, `resolveWebAuthnOriginContext`, `isSignCounterRegression`) so `apps/server`
  and `apps/hub` execute identical verification rules without drifting.
- **Storage (`auth_passkeys` on backend, `hub_passkeys` on Hub):** Stores public keys (COSE bytes),
  credential IDs, bound `rp_id`, monotonic sign counters, transports, labels, and timestamps. Public
  material only — nothing secret, so no `secret-box` is needed. Every lookup reads fresh from SQLite
  with no in-memory cache so deleting a passkey takes effect on its very next login.
- **Unauthenticated surface & Hub isolation:** `POST /api/auth/passkeys/login/start` and
  `POST /api/auth/passkeys/login/verify` are added to `PUBLIC_API_PATHS` (exact-match `Set`) on both
  the backend and the Hub, rate-limited like `login` (`8/min`), and Origin-checked in-handler via
  `resolveWebAuthnOriginContext` (requiring HTTPS on a domain name, or `localhost` / `*.localhost`;
  rejecting plain HTTP and IPv4/IPv6 literals). On the Hub, `PROXY_DENY_PREFIXES` blocks
  `/api/auth/passkeys/` (and bare `/api/auth/passkeys`) so nothing passkey-related is ever proxied
  through `/h/<id>/`.
- **Browser UX:** `LoginPage` offers "Sign in with passkey" plus conditional UI autofill
  (`autoComplete="current-password webauthn"`, empty `allowCredentials` per WebAuthn Level 3) when
  in a WebAuthn-eligible secure context and passkeys exist for the current hostname. Over plain HTTP
  on a LAN/Tailscale IP or raw IP address, both `LoginPage` and `PasskeysSection` render a calm
  explanation pointing to device approval instead of a broken button.

### Device approval & active login sessions (PA-224)

Device approval ("sign in with another device") lets an already logged-in browser authorize a new
browser using a short single-use code (`XXXX-XXXX`), and works over plain HTTP (LAN / Tailscale)
where WebAuthn passkeys cannot:

- **Shared in-memory store (`packages/node-kit/src/device-auth.ts`):** `DeviceApprovalStore` is
  shared by `apps/server` and `apps/hub`. Pending requests live only in memory (5-minute TTL,
  non-evicting cap of 16 active entries, cleared on restart). `POST /api/auth/device/start` returns
  an 8-character unambiguous `XXXX-XXXX` `userCode` plus a 256-bit `deviceSecret` (retained only as
  its SHA-256 digest in memory). The code alone grants nothing — only the holder of `deviceSecret`
  can redeem a session via `POST /api/auth/device/poll`.
- **Two-step review & cookie-session-only approval:** On a logged-in device (overflow menu →
  "Approve a device…", Settings → "Approve a device", or Hub → "Approve a device"), entering the
  code calls `POST /api/auth/device/lookup` (code in JSON body, never in URL) to display the
  requesting device's User-Agent, IP, and request time before confirming `POST /api/auth/device/approve`
  (or `POST /api/auth/device/deny`). Approving immediately wipes the user code (single-use); the
  next `poll` deletes the entry before calling `createSession` and setting the standard HttpOnly
  cookie. `lookup`, `approve`, `deny`, `GET /api/auth/sessions`, and `DELETE /api/auth/sessions/:id`
  all require a **real browser cookie session** and refuse every non-cookie principal class.
- **Unauthenticated surface & Hub isolation:** `POST /api/auth/device/start` (`8/min`) and
  `POST /api/auth/device/poll` (`60/min`) are added to `PUBLIC_API_PATHS` (exact-match `Set`) on
  both the backend and the Hub, and run the same in-handler `isOriginAllowed` check as `login`. On
  the Hub, `PROXY_DENY_PREFIXES` blocks `/api/auth/device/` and `/api/auth/sessions/` (and their
  bare forms) so neither is ever proxied through `/h/<id>/`.
- **Active login sessions (`GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id`):** Lists
  active (unexpired) browser sessions using non-reversible SHA-256 derived public IDs (`sessionPublicId`
  / `sessionIdPrefix`) so raw session cookie values never leave the server. Signing a session out
  deletes its row immediately so that device gets `401` on its very next request.

### Sliding login sessions (PA-223)

Browser login sessions (minted via master token, passkey, or device approval) use **sliding** expiry
on both the standalone backend and the Hub, sharing the calculation and cookie helpers in
`packages/node-kit/src/session-expiry.ts`:

- **Idle timeout + absolute cap:** `POCKETAGENT_SESSION_TTL_HOURS` (and
  `POCKETAGENT_HUB_SESSION_TTL_HOURS`, default `720` = 30 days) is the **idle** timeout;
  `POCKETAGENT_SESSION_MAX_LIFETIME_HOURS` (and `POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS`,
  default `8760` = 1 year; `0` = no cap) caps total lifetime from `created_at` even while active.
  Both idle timeout and max lifetime are enforced on read, on session listing (`GET /api/auth/sessions`),
  and on boot purge — lowering the cap takes effect immediately without waiting for a DB write.
- **Throttled DB writes + lockstep cookie refresh:** `validateSession` updates `last_seen_at` and
  `expires_at` in one SQLite statement at most once per minute (`DEFAULT_SESSION_TOUCH_INTERVAL_MS`).
  Whenever `expires_at` moves, the HTTP response re-issues `Set-Cookie` (`HttpOnly`, `SameSite=Strict`,
  `Secure` per `cookieSecure`, fresh `Max-Age` bounded by the cap) via the `onSend` hook — and
  explicitly on hijacked responses (`openSseStream` on the backend and `proxyHttp` on the Hub, after
  `downstreamHeaders` has stripped any backend `Set-Cookie`). WebSocket upgrades validate with
  `{ slide: false }` so the DB deadline never drifts ahead of a browser cookie when no `Set-Cookie`
  header can be emitted, and logout / self-revocation clear the cookie without emitting a refresh.
- **Scope:** Applies only to browser login sessions (`auth_sessions` / `hub_sessions`). Non-expiring
  machine credentials (`pah_` hub credentials, `pam_`/`pan_`/`phm_` MCP tokens, `pax_` Page Watch
  tokens) are untouched.

## Invariants

- **`/health` is the only unauthenticated *read*, and nothing sensitive may be added to it.**
  It stays public because a Hub has to decide whether a backend is usable *before* it can
  present a credential to it (PA-61) — so `version` and `protocol` are readable by anyone who
  can reach the port, which is a deliberate decision rather than an oversight: the old
  hardcoded `0.1.0` disclosed nothing, and a real semver tells a caller exactly which build,
  and therefore which known bugs, they are looking at. That is the whole budget. A git SHA,
  build host, Node version, path or config value belongs behind the cookie (`/api/hosts`, or
  the settings snapshot), and `health.test.ts` asserts the response has exactly four keys so
  adding a fifth is a decision someone has to make on purpose. `HealthResponse` is also now
  load-bearing rather than decorative — the handler's return type is annotated with it and the
  browser's probe parses it — because it sat unused long enough for its neighbour
  `ProjectListResponse` to silently drift from the route it describes.
- **Passkey (WebAuthn) login invariants (PA-225).** The master token (`POCKETAGENT_AUTH_TOKEN` /
  `POCKETAGENT_HUB_AUTH_TOKEN`) remains the emergency break-glass login and the **only** way to
  create the first session on a fresh install. Registering, listing, renaming, or deleting a passkey
  requires a **real browser cookie session** and refuses every non-cookie principal (Hub credentials
  `pah_`, MCP tokens `pam_`/`phm_`/`pan_`, Page Watch tokens `pax_`, master token as Bearer, and
  in-process MCP principals) with 401/403 (`cookie_session_required`). Challenges are single-use
  (deleted on first `consume()` even on failure), short-TTL, bounded, in-memory only, and bound to
  `{ kind, origin, rpId, sessionId (for registration) }`. Verification enforces `userVerification: 'required'`
  (`flags.uv` checked), exact `Origin`, exact hostname `rpId` (and matching stored `rp_id`), and
  sign-counter regression refusal (`storedCounter > 0 && newCounter <= storedCounter` refused with
  401 and logged at `warn`). `PUBLIC_API_PATHS` adds only exact `/api/auth/passkeys/login/start` and
  `/api/auth/passkeys/login/verify` (rate-limited like `login` and Origin-checked in-handler); the
  Hub's `PROXY_DENY_PREFIXES` blocks `/api/auth/passkeys/` so backend passkeys are never usable or
  proxied through `/h/<id>/`. Audit log lines carry only the passkey `label` and `credentialIdPrefix`
  — never challenges, challenge IDs, assertions, raw signatures, or raw library error messages (which
  interpolate challenges). Asserted in `apps/server/tests/passkeys.test.ts`,
  `apps/hub/tests/hub-passkeys.test.ts`, `apps/hub/tests/proxy-allowlist.test.ts`,
  `apps/web/src/pages/LoginPage.test.tsx`, `apps/web/src/components/PasskeysSection.test.tsx`, and
  `pnpm demo:passkeys-ui`.
- **Device approval & active login session invariants (PA-224).** The master token remains the
  emergency break-glass login and the **only** way to create the first session. Device lookup,
  approval, denial, session listing, and per-session sign-out all require a **real browser cookie
  session** and refuse every non-cookie principal class (Hub credentials `pah_`, MCP tokens
  `pam_`/`phm_`/`pan_`, Page Watch tokens `pax_`, master token as Bearer, and in-process MCP
  principals) with `401`/`403` (`cookie_session_required`). `PUBLIC_API_PATHS` widens by only the
  exact paths `/api/auth/device/start` and `/api/auth/device/poll`, both rate-limited (`8/min` and
  `60/min`) and Origin-checked in-handler identically to `login`; the Hub's `PROXY_DENY_PREFIXES`
  blocks `/api/auth/device/` and `/api/auth/sessions/` so backend device auth and login sessions are
  never reachable through `/h/<id>/`. The user code alone grants nothing (only the initiating
  browser's 256-bit `deviceSecret` can redeem a session), requests are single-use, short-TTL,
  in-memory only (gone on restart), bounded by a non-evicting pending cap (`too_many_pending` 429),
  and **no timeout ever decays into approval**. Active session lists use non-reversible SHA-256
  public IDs (`sessionPublicId` / `sessionIdPrefix`) and never expose raw cookie values; audit lines
  carry `sessionIdPrefix`, `userAgent`, and `ip` (and failed approvals/lookups are logged at `warn`),
  never codes, device secrets, or raw session cookies. Asserted in
  `apps/server/tests/device-auth.test.ts`, `apps/hub/tests/hub-device-auth.test.ts`,
  `apps/hub/tests/proxy-allowlist.test.ts`, `apps/web/src/components/DeviceAuth.test.tsx`,
  `apps/web/src/pages/LoginPage.test.tsx`, `apps/web/src/hosts/hub-view.test.ts`, and
  `pnpm demo:device-auth-ui`.
- **Sliding login session invariants (PA-223).** Browser sessions minted by master token, passkey,
  or device approval extend `expires_at` to `min(now + ttlMs, created_at + maxLifetimeMs)` (or
  `now + ttlMs` when `maxLifetimeMs === 0`), throttled to at most one DB write per minute. Every
  HTTP response that moves `expires_at` — including `GET /api/auth/me`, backend SSE streams, and
  Hub-proxied `/h/*` / `/api/*` requests — re-issues `Set-Cookie` with `HttpOnly`, `SameSite=Strict`,
  `Secure` per `cookieSecure`, and fresh `Max-Age`; `POST /api/auth/logout` and self-revocation
  never emit a conflicting refresh cookie; and Hub credentials (`pah_`), MCP tokens (`pam_`/`pan_`/`phm_`),
  and Page Watch tokens (`pax_`) remain non-expiring and unaffected. Asserted in
  `apps/server/tests/auth.test.ts`, `apps/server/tests/config.test.ts`,
  `apps/server/tests/settings-fields.test.ts`, and `apps/hub/tests/hub-auth.test.ts`.
- **code-server SSO reverse proxy & `/code/` / `/h/<id>/code/` auth gate (PA-228, PA-238).**
  - *Lifecycle decision (Option 2 — operator-supervised local target):* PocketAgent does **not**
    spawn or supervise `code-server`; the operator supervises it externally (e.g. systemd or a
    Docker sidecar sharing a private Unix-socket volume) and points
    `POCKETAGENT_CODE_SERVER_SOCKET` at an absolute Unix socket path (preferred) or a plain
    `http://` loopback origin (`127.0.0.1`, `localhost`, `[::1]`). Rationale: smaller,
    lower-privilege surface with zero client/server argv or child-lifecycle coupling, and
    restarting PocketAgent (`POST /api/admin/restart`) drops only the proxy sockets without
    killing running editor extensions, language servers, or integrated terminals inside
    code-server. `POCKETAGENT_CODE_SERVER_SOCKET` is strictly boot-time (never in
    `SETTINGS_FIELDS`, never editable over HTTP or MCP) so neither a Hub nor an MCP client can
    retarget `/code/` at another local socket (such as Docker) or loopback service; non-loopback
    hosts, non-`http:` schemes, credentials, subpaths, and relative paths fail boot (`ConfigError`).
    Operators must disable code-server's own password (`--auth none --abs-proxy-base-path /code`)
    **only** once code-server listens exclusively on that private Unix socket or loopback address
    and is reachable solely through PocketAgent.
  - *Load-bearing `/code/` gate (backend):* `apps/server/src/app.ts`'s single `onRequest` hook
    explicitly names `isCodeServerPath(url)` (`/code`, `/code/*`, and single-decoded `/%63ode*`)
    before the public-SPA early return — matching `/mcp`'s explicit treatment, so `/code/*` is
    always closed while `/codex` and `/codefoo` stay on the public SPA shell. Unauthenticated
    top-level browser navigations redirect `302` to `/` (`Cache-Control: no-store`); all other
    unauthenticated requests and WebSocket upgrades return `401`; and code-server is **never
    dialed** until authenticated.
  - *Accepted credential classes & Hub security posture (PA-238):* On a backend, `/code/*` (HTTP
    and WebSocket) accepts ONLY a local browser cookie session (`pocketagent_sid`) **or** a valid,
    unrevoked bound Hub credential (`pah_`). Every other bearer credential class — MCP tokens
    (`pam_`/`phm_`/`pan_`), Page Watch extension tokens (`pax_`, refused even alongside a cookie),
    the master token as Bearer — and in-process MCP principals (`InternalApiClient`,
    `403 cookie_session_required`) remain refused everywhere under `/code/`. Security posture
    rationale: a bound Hub already holds full remote-control `pah_` access to its bound backends
    (consistent with the PA-66 front-server reversal model), and Hub-proxied `/code/` extends that
    to the backend's opt-in local code-server **only** when the operator configured
    `POCKETAGENT_CODE_SERVER_SOCKET` at boot. Revoking the Hub's `pah_` credential on the backend
    (`DELETE /api/auth/hubs/:id`) immediately tears down any live Hub-proxied `/code/*` WebSockets
    via `HubCredentialStore.onCredentialRevoked` without disturbing local browser sessions.
  - *Hub SSO proxy gate (`/h/<id>/code/*`, PA-238):* On the Hub (`apps/hub`), `resolveProxyTarget`
    routes `/h/<id>/code` and `/h/<id>/code/*` (explicit `/h/<id>/` prefix required; bare `/code/`,
    `/codex`, and `/codefoo` remain on the Hub SPA shell, while `/h/<id>/codex`, `/h/<id>/codefoo`,
    `/h/<id>/CODE/`, and `/h/<id>/%63ode/` return `404` without dialing any backend) to the bound
    backend's `/code/*` — gated strictly by a real Hub browser cookie session (`pocketagent_hub_sid`).
    Every non-cookie credential, including `phm_` Hub MCP tokens (refused even alongside a cookie),
    is rejected with `401`; unauthenticated top-level browser navigations redirect `302` to `/`
    (`Cache-Control: no-store`); all other unauthenticated HTTP requests and WebSocket upgrades
    return `401`; and **no backend is dialed** until authenticated. The frontend's `codeServerLink`
    reads `useHubHostId()` from `HostProvider` so that behind a Hub, `/code/` always resolves to
    `/h/<hostId>/code/?folder=...` — including for the Hub's default host — while standalone
    backends keep `/code/?folder=...` and legacy external URLs (`https://...`) stay untouched.
  - *Dumb-pipe WS splice, header hygiene, framing, sliding expiry, & live revocation:* Both backend
    (`/code/*`, `apps/server/src/code-server/ws.ts`) and Hub (`/h/<id>/code/*`,
    `apps/hub/src/proxy/ws.ts`) intercept WebSocket upgrades on `app.server`'s raw `upgrade` event
    so no WebSocket library or frame parser ever touches editor/terminal frames; nothing is logged
    or buffered (transport errors log only a stable `errCode`, never `err.message`, socket paths,
    or traffic), and an `'error'` listener is attached before any refusal write and kept attached
    with zero gap until the splice installs its own. `isOriginAllowed` is enforced on every
    non-GET/HEAD request and every WebSocket upgrade. Hub cookies never leave the Hub, `pah_`
    credentials never reach code-server, upstream `Set-Cookie` headers are dropped on both HTTP
    responses and WebSocket `101` responses, and `Location` redirects are rewritten to stay inside
    `/h/<id>/code/` (Hub) / `/code/` (backend). Every proxied HTTP request uses explicit
    `bodyFramingFor` (shared in `packages/node-kit/src/proxy-framing.ts`) inside a raw-stream
    plugin scope. Proxied HTTP responses re-issue sliding-session `Set-Cookie` headers (PA-223),
    while WebSocket upgrades validate with `{ slide: false }`. Live spliced sockets are tracked per
    browser session (and per host on the Hub), wired to `onSessionRevoked` /
    `onAllSessionsRevoked` and a periodic unref'd `auth.purgeExpired()` sweep (30 s, wrapped in
    `try/catch`, cleared in `preClose`/`onClose`), so logout, per-session revocation, idle TTL /
    absolute lifetime expiry, or host disable/removal immediately tears down open code-server
    WebSockets without disturbing sibling sessions or hosts. Asserted in
    `apps/server/tests/code-server.test.ts`, `apps/server/tests/config.test.ts`,
    `apps/hub/tests/proxy-allowlist.test.ts`, `apps/hub/tests/code-server-proxy.test.ts`,
    `apps/web/src/components/PocketAgentsSection.test.tsx`,
    `apps/web/src/components/ProjectList.test.tsx`,
    `apps/web/src/components/NotesSection.test.tsx`, and `pnpm demo:code-server-ui`.
