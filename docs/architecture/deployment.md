# Deployment and environment variable reference

## Deployment Topologies

PocketAgent supports two main deployment topologies:

### 1. Standalone Deployment
* A single backend server process (`apps/server`, or container image `pocketagent-server`) serves the Fastify API, handles WebSocket terminal connections, and serves the static web bundle on port `8787` (default).
* Suitable for single-machine setups.
* Agents run on the local host (or inside the container).

### 2. Hub + N Backends Topology
* A one-origin gateway (`apps/hub`, or container image `pocketagent-hub`) runs on port `8788` (default) and fronts multiple backend instances (`apps/server`).
* **Single Origin & Routing:** The browser connects exclusively to the Hub (`https://hub.example.com/#/h/<hostId>/`). The Hub proxies HTTP API calls (`/h/<hostId>/api/*`) and transparently splices WebSocket terminal connections at the TCP level.
* **Security & Scoped Credentials:** The Hub stores no master tokens. When adding a host, the backend master token is exchanged once for a scoped `pah_` credential (`POST /api/auth/hub-bind`), stored as an AES-256-GCM ciphertext on the Hub and as `sha256(token)` on the backend. Each backend can revoke the Hub's access at any time from **Settings → Hubs** without restarting.
* **Notification Relay (PA-73):** Web Push is owned by the Hub. Backends expose an authenticated SSE stream (`GET /api/push/events`); the Hub maintains persistent relay connections to bound hosts, rewrites notification deep links to the Hub origin, and pushes to subscribed browsers.
* **Inbound Webhooks:** Webhooks (`/api/hooks/*`) are **never** proxied through the Hub; Jira and Bamboo deliver directly to the specific backend handling the repository.

---

## Container Images & Volume Contract

### Images
Build images using `docker/build.sh` (never bare `docker build`, which misses pinned versions and build stamps):
* `docker/build.sh` (or `docker/build.sh thin`): Base backend image `pocketagent-server:<version>` without preinstalled agent CLIs.
* `docker/build.sh claude`: Backend image with pinned Claude Code installed.
* `docker/build.sh all`: Backend image with pinned Claude Code, Codex, Opencode, and Pi installed.
* `docker/build.sh hub`: Gateway image `pocketagent-hub:<version>`.

### Volume Contract
* **Data Root (`POCKETAGENT_DATA_DIR`):** Set to `/var/lib/pocketagent` in containers. Holds `pocketagent.db`, `planner-workspaces/`, and `planner-skills/`. Must be mounted on a persistent volume. The server refuses to boot if `POCKETAGENT_DATA_DIR` resolves inside any workspace root.
* **User Home (`$HOME`):** Mount the host user's home directory (or dedicated agent home) to `/home/pocketagent`. Contains CLI configs and credentials (`~/.claude`, `~/.gemini`, `~/.pi`), `~/.gitconfig`, and `~/.npm-global` (on-demand agent install prefix).
* **Workspace Roots & Identical-Mount-Paths Requirement:**
  > [!IMPORTANT]
  > **Workspace roots must be mounted at the exact same absolute path inside the container as on the host.**
  > (e.g. `-v /data/repos/my-project:/data/repos/my-project`).
  > Claude Code derives transcript storage directories by hashing the absolute working directory path (`/` replaced with `-`, lossy and irreversible). If mounted at a different path inside the container, existing conversation transcripts become completely undiscoverable. Furthermore, database tables (`workspaces`, `sessions`, `cron_jobs`, `webhook_deliveries`, `webhook_issue_sessions`) store absolute paths.
* **Permissions & UID Mapping:**
  * Containers start as root so the entrypoint can remap the internal `pocketagent` user to the host's `PUID` and `PGID` environment variables, then privileges are permanently dropped.
  * **The entrypoint never chowns a mounted volume.** If a mounted directory is not writable by the remapped user, the entrypoint exits immediately with code `78` and prints the exact host `chown` command to run.

---

## TLS & Reverse-Proxy Posture

* **Single Origin Termination:** In both topologies, PocketAgent binds to loopback (`127.0.0.1`) by default. Terminate TLS at the reverse proxy or VPN edge:
  1. **Tailscale Serve (Recommended):** `tailscale serve --bg 8787` (standalone) or `tailscale serve --bg 8788` (Hub). Zero-config HTTPS within your tailnet.
  2. **Caddy / Traefik / Nginx:** Forward to loopback with WebSocket upgrade headers enabled (`Upgrade`, `Connection "upgrade"`) and long timeouts (PTYs idle for hours).
* **Proxy Configuration:**
  * Set `POCKETAGENT_TRUST_PROXY=true` so the rate limiter and audit logs see the real client IP from `X-Forwarded-For`.
  * Set `POCKETAGENT_ALLOWED_ORIGINS=https://hub.yourdomain.com` for CSRF validation.
  * `POCKETAGENT_COOKIE_SECURE=true` is the default in production (`NODE_ENV=production`). If deliberately accessing over plain HTTP across an internal trusted VPN, set `POCKETAGENT_COOKIE_SECURE=false` or cookies will be rejected by the browser.

---

## Environment Variables Reference

### Backend Server (`apps/server`)

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. Non-loopback logs a warning. |
| `PORT` | `8787` | Port to listen on. |
| `POCKETAGENT_AUTH_TOKEN` | — | **Required.** Operator access token (minimum 24 characters). |
| `POCKETAGENT_DATA_DIR` | `<checkout>/data` | Directory for `pocketagent.db`, planner workspaces, and planner skills. Refused if inside a workspace root. |
| `POCKETAGENT_WORKSPACE_ROOTS` | — | Comma-separated list of directories to seed project folders on initial DB setup. |
| `POCKETAGENT_ALLOWED_ORIGINS` | same-origin | Comma-separated allowed HTTP origins for CORS/CSRF checks. |
| `POCKETAGENT_TRUSTED_FEED_ORIGINS` | unset | Comma-separated exact `scheme://host[:port]` origins (e.g. `http://zhihu-bridge:8090`) permitted to resolve to private/loopback IPs in the Notes feed reader (PA-340). Strictly boot-time only; rejects wildcards, paths, embedded credentials, and non-`http(s)` schemes; re-evaluated on every redirect hop. |
| `POCKETAGENT_TRUST_PROXY` | `false` | Enable to trust `X-Forwarded-For` from reverse proxies. |
| `POCKETAGENT_COOKIE_SECURE` | auto (`true` in prod) | Flag for `Secure` cookie attribute. Set to `false` if serving over plain HTTP on private VPN. |
| `POCKETAGENT_SESSION_TTL_HOURS` | `720` | Browser session idle timeout in hours (default 30 days). Active sessions slide forward on use (PA-223). |
| `POCKETAGENT_SESSION_MAX_LIFETIME_HOURS` | `8760` | Absolute browser session lifetime cap from login in hours (default 1 year; `0` disables the cap, PA-223). |
| `MAX_SESSIONS` | `10` | Maximum concurrent active terminal sessions. |
| `OUTPUT_BUFFER_BYTES` | `16777216` | Size of in-memory terminal replay buffer per session (default 16MB). |
| `SESSION_IDLE_TIMEOUT` | `0` | Seconds of inactivity before auto-killing session (`0` disables). |
| `POCKETAGENT_BACKEND` | `direct` | Process backend: `direct` (child process) or `tmux` (persistent tmux server). In containers, use `direct`. |
| `POCKETAGENT_TMUX_BIN` | `tmux` | Path to tmux binary. |
| `POCKETAGENT_TMUX_SOCKET` | `pocketagent` | Private tmux socket name. |
| `POCKETAGENT_ADOPT_TMUX_SOCKET` | unset | Foreign tmux socket to adopt existing user panes from. |
| `POCKETAGENT_TMUX_SESSION_SCOPE_SLICE` | unset | Linux-only (`systemd-run --user --scope`) user slice for tmux process isolation; refused at config load and settings update on macOS. |
| `POCKETAGENT_GLOBAL_SKIP_PERMISSIONS` | `false` | **Dangerous:** Initial seed to globally bypass tool approvals. |
| `POCKETAGENT_SHELL` | `$SHELL` (`/bin/zsh` on macOS, `/bin/bash` on Linux) | Default shell executable. |
| `POCKETAGENT_CLAUDE_BIN` | `claude` | Path to Claude Code CLI binary. |
| `POCKETAGENT_AGY_BIN` | `agy` | Path to Google Antigravity CLI binary. |
| `POCKETAGENT_OPENCODE_BIN` | `opencode` | Path to Opencode CLI binary. |
| `POCKETAGENT_CODEX_BIN` | `codex` | Path to OpenAI Codex CLI binary. |
| `POCKETAGENT_PI_BIN` | `pi` | Path to Pi CLI binary. |
| `POCKETAGENT_AGENT_INSTALL_PREFIX` | `~/.npm-global` | npm-fallback install prefix. Since PA-104, agents are installed by their official installers into their official locations; this prefix is searched last, and leftover copies here are reported in Settings. |
| `POCKETAGENT_SETTINGS_ENC_KEY` | unset | Base64-encoded 32-byte key to encrypt custom provider API keys, CI credentials, and per-source Notes feed bearer tokens (`note_feed_source_secrets`) at rest. |
| `POCKETAGENT_PUSH_CONTACT` | `mailto:pocketagent@localhost` | VAPID contact email/URI for Web Push notifications. |
| `POCKETAGENT_APNS_KEY_PATH` | unset | Boot-time path to Apple APNs `.p8` (PKCS#8 EC P-256) key for direct HTTP/2 push (PA-337). Requires `KEY_ID` and `TEAM_ID`. Never bundle in images. |
| `POCKETAGENT_APNS_KEY_ID` | unset | 10-character Apple APNs Key ID (required with `POCKETAGENT_APNS_KEY_PATH`). |
| `POCKETAGENT_APNS_TEAM_ID` | unset | 10-character Apple Developer Team ID (required with `POCKETAGENT_APNS_KEY_PATH`). |
| `POCKETAGENT_APNS_BUNDLE_ID` | `com.shifamily.pocketagent` | Primary iOS APNs `apns-topic` bundle identifier used for direct APNs delivery. |
| `POCKETAGENT_APNS_MACOS_BUNDLE_ID` | `<bundleId>.macos` (`com.shifamily.pocketagent.macos`) | Optional `PaidRelease` macOS APNs `apns-topic` bundle identifier allowed alongside iOS under the same `.p8` key (PA-429). |
| `POCKETAGENT_APNS_RELAY_URL` | unset | Optional stateless `https://` APNs relay URL (no credentials) used when direct APNs is unset. |
| `POCKETAGENT_FCM_SERVICE_ACCOUNT_PATH` | unset | Boot-time path to Google FCM HTTP v1 service-account JSON for direct Android push (PA-371). Mutually exclusive with `POCKETAGENT_FCM_SERVICE_ACCOUNT_JSON`. Never commit or bundle in images. |
| `POCKETAGENT_FCM_SERVICE_ACCOUNT_JSON` | unset | Boot-time inline Google FCM HTTP v1 service-account JSON string (PA-371). Mutually exclusive with `POCKETAGENT_FCM_SERVICE_ACCOUNT_PATH`. Never stored in DB or exposed via API. |
| `POCKETAGENT_FCM_PROJECT_ID` | service-account `project_id` | Optional Firebase project ID override for FCM HTTP v1 delivery. |
| `POCKETAGENT_ANDROID_PUSH_PACKAGE_ID` | `com.shifamily.pocketagent` | Android application ID for native Android push metadata. |
| `POCKETAGENT_ANDROID_PUSH_RELAY_URL` | unset | Optional `https://` UnifiedPush / ntfy / webhook relay URL (no embedded credentials) for Android push when direct FCM is unset. |
| `POCKETAGENT_ANDROID_PUSH_RELAY_TOKEN` | unset | Optional Bearer token sent strictly to `POCKETAGENT_ANDROID_PUSH_RELAY_URL` (never to client-supplied per-device `relayUrl`s). |
| `POCKETAGENT_CODE_SERVER_SOCKET` | unset | Local Unix socket path (preferred) or loopback `http://` URL proxied at `/code/` behind PocketAgent's auth gate (PA-228 standalone cookie session; PA-238 bound Hub `pah_` via `/h/<id>/code/`; boot-time only, non-loopback refused). |
| `POCKETAGENT_CODE_SERVER_URL` | unset | Legacy external base URL for code-server deep links (ignored while `POCKETAGENT_CODE_SERVER_SOCKET` is set). |
| `POCKETAGENT_WEB_DIST` | `<checkout>/apps/web/dist` | Directory where compiled frontend bundle is located. |
| `POCKETAGENT_BUILD_VERSION` | `package.json` | Semver reported on `/health` and `HostInfo.version`. |
| `LOG_LEVEL` | `info` | Fastify logger level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`). |
| `NODE_ENV` | `development` | Environment mode (`development`, `production`, `test`). |

### Hub Gateway (`apps/hub`)

| Variable | Default | Description |
| --- | --- | --- |
| `POCKETAGENT_HUB_AUTH_TOKEN` | — | **Required.** Operator credential for Hub web UI and API (min 24 chars). Never reuse backend tokens. |
| `POCKETAGENT_SETTINGS_ENC_KEY` | — | **Required on Hub.** 32-byte base64 key encrypting per-backend scoped credentials in `pocketagent-hub.db`. |
| `POCKETAGENT_HUB_HOST` | `127.0.0.1` | Bind address for Hub gateway. |
| `POCKETAGENT_HUB_PORT` | `8788` | Port for Hub gateway. |
| `POCKETAGENT_HUB_DATA_DIR` | `<checkout>/data/hub` | Directory for `pocketagent-hub.db` (host registry and template definitions). |
| `POCKETAGENT_HUB_SESSION_TTL_HOURS`| `720` | Idle timeout in hours for Hub browser session cookies (default 30 days; sliding on use, PA-223). |
| `POCKETAGENT_HUB_SESSION_MAX_LIFETIME_HOURS`| `8760` | Absolute lifetime cap in hours for Hub browser sessions from login (default 1 year; `0` disables the cap, PA-223). |
| `POCKETAGENT_HUB_LATEST_RELEASE` | unset | Pinned latest release string for fleet version drift detection. |
| `POCKETAGENT_HUB_PUSH_CONTACT` | `mailto:pocketagent@localhost` | VAPID contact claim for Hub-managed Web Push relay. |
| `POCKETAGENT_HUB_APNS_KEY_PATH` | unset | Boot-time path to Apple APNs `.p8` key for direct Hub HTTP/2 push (PA-337). Requires `KEY_ID` and `TEAM_ID`. |
| `POCKETAGENT_HUB_APNS_KEY_ID` | unset | 10-character Apple APNs Key ID for Hub direct APNs. |
| `POCKETAGENT_HUB_APNS_TEAM_ID` | unset | 10-character Apple Developer Team ID for Hub direct APNs. |
| `POCKETAGENT_HUB_APNS_BUNDLE_ID` | `com.shifamily.pocketagent` | Primary iOS APNs `apns-topic` bundle identifier for Hub direct APNs. |
| `POCKETAGENT_HUB_APNS_MACOS_BUNDLE_ID` | `<bundleId>.macos` (`com.shifamily.pocketagent.macos`) | Optional `PaidRelease` macOS APNs `apns-topic` bundle identifier for Hub direct APNs alongside iOS (PA-429). |
| `POCKETAGENT_HUB_APNS_RELAY_URL` | unset | Optional stateless `https://` APNs relay URL for Hub when direct APNs is unset. |
| `POCKETAGENT_HUB_FCM_SERVICE_ACCOUNT_PATH` | unset | Boot-time path to Google FCM HTTP v1 service-account JSON for Hub Android push (PA-371). Never commit or bundle in images. |
| `POCKETAGENT_HUB_FCM_SERVICE_ACCOUNT_JSON` | unset | Boot-time inline Google FCM HTTP v1 service-account JSON for Hub Android push (PA-371). |
| `POCKETAGENT_HUB_FCM_PROJECT_ID` | service-account `project_id` | Optional Firebase project ID override for Hub FCM HTTP v1 delivery. |
| `POCKETAGENT_HUB_ANDROID_PUSH_PACKAGE_ID` | `com.shifamily.pocketagent` | Android application ID for Hub native Android push metadata. |
| `POCKETAGENT_HUB_ANDROID_PUSH_RELAY_URL` | unset | Optional `https://` UnifiedPush / ntfy / webhook relay URL for Hub Android push when direct FCM is unset. |
| `POCKETAGENT_HUB_ANDROID_PUSH_RELAY_TOKEN` | unset | Optional Bearer token sent strictly to `POCKETAGENT_HUB_ANDROID_PUSH_RELAY_URL`. |
| `POCKETAGENT_ALLOWED_ORIGINS` | same-origin | Allowed origins for Hub access. |
| `POCKETAGENT_COOKIE_SECURE` | auto (`true` in prod) | `Secure` attribute for `pocketagent_hub_sid` cookie. |
| `POCKETAGENT_TRUST_PROXY` | `false` | Trust `X-Forwarded-For` on Hub. |
| `POCKETAGENT_WEB_DIST` | `<checkout>/apps/web/dist` | Directory where frontend bundle is served from. |

