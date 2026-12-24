# Zhihu Bridge Sidecar (`services/zhihu-bridge`)

Standalone, self-contained Docker sidecar exposing standard **JSON Feed 1.1**, **RSS 2.0**, lazy **WebP media optimization**, and a mobile-friendly reverse-proxy sign-in UI (`/auth`) for private Zhihu collections (`收藏夹`).

Explicitly isolated from PocketAgent's root `pnpm-workspace.yaml`, root `pnpm-lock.yaml`, and `VERSIONED_PACKAGES`.

## Endpoints

| Route | Auth | Description |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe returning `{ "ok": true }` (zero private data) |
| `GET /status` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Sync state (`idle \| syncing \| auth_required`), per-collection counts, last sync timestamp |
| `GET /feeds/all.json?cursor=...&limit=50` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Paginated JSON Feed 1.1 (`application/feed+json`) across all cached items |
| `GET /feeds/collection/:id.json?cursor=...&limit=50` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Paginated JSON Feed 1.1 for one collection |
| `GET /feeds/all.xml` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Standard RSS 2.0 (`application/rss+xml`) with `<content:encoded>` and `<category>` |
| `GET /feeds/collection/:id.xml` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Standard RSS 2.0 for one collection |
| `GET /media/:key` | Bearer `ZHIHU_BRIDGE_FEED_TOKEN` | Lazy WebP optimizer (max 1600px width, 5 MiB animated GIF cap, bounded on-disk LRU cache, strict `*.zhimg.com`/`zhihu.com` allowlist) |
| `GET /auth`, `/auth/*`, `WS /auth/ws` | `ZHIHU_BRIDGE_ADMIN_TOKEN` + `HttpOnly`/`SameSite=Lax` cookie | Mobile-friendly live Chromium CDP screencast for Zhihu sign-in/verification, collection picker, and Backfill / Sync Now / Resume controls |

When Zhihu redirects to login, returns `401`/`403`, or shows a verification challenge, sync pauses immediately at the saved SQLite cursor (zero CAPTCHA bypass or `x-zse-96` reverse-engineering) and sets `X-Bridge-Auth-Required: 1` on `/status` and `/feeds/*`.

## Development

```bash
cd services/zhihu-bridge
npm ci --include=dev
npm test
npm run typecheck
npm run build
```

## Docker Build

```bash
# Content-hashed CI / local build (skips when :src-<hash12> is already published):
../../scripts/build-zhihu-bridge.sh --dry-run
../../scripts/build-zhihu-bridge.sh -r ""

# Direct standalone Docker build:
docker build services/zhihu-bridge -t pocketagent-zhihu-bridge:local
```

See [docker/compose.zhihu-bridge.yaml](../../docker/compose.zhihu-bridge.yaml) for full sidecar + reverse-proxy deployment.
