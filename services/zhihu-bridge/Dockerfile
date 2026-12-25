# Standalone Zhihu Bridge Sidecar (PA-343)
#
# Self-contained multi-stage Docker build (context: services/zhihu-bridge/):
#   docker build services/zhihu-bridge -t pocketagent-zhihu-bridge:local
#
# Runs strictly as non-root (`zhihu`, uid/gid 1000) and never chowns mounted
# volumes. Chromium is launched on demand and shut down cleanly via CDP
# `Browser.close` after an idle timeout so idle RAM stays minimal.

ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------------------
# deps — install full dependencies (including devDeps + native build tools)
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps

ENV CI=true \
    NODE_ENV=development

RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
        build-essential \
        ca-certificates \
        python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund

# ---------------------------------------------------------------------------
# build — compile TypeScript to dist/
# ---------------------------------------------------------------------------
FROM deps AS build

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

# ---------------------------------------------------------------------------
# prod-deps — prune devDependencies on the toolchain stage
# ---------------------------------------------------------------------------
FROM deps AS prod-deps

RUN npm ci --omit=dev --no-audit --no-fund

# ---------------------------------------------------------------------------
# runtime — lean Node 22 + Playwright Chromium + sharp + better-sqlite3
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers

RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
        ca-certificates \
        fonts-wqy-zenhei \
        tini \
    && rm -rf /var/lib/apt/lists/*

# Non-root runtime user (uid/gid 1000). Removing the unused `node` account
# keeps uid 1000 unambiguous inside the container.
RUN userdel --remove node 2>/dev/null || true \
    && groupadd --gid 1000 zhihu \
    && useradd --uid 1000 --gid 1000 --shell /bin/bash --create-home zhihu \
    && install -d -o zhihu -g zhihu -m 0755 /data

WORKDIR /app

# Install production node_modules and matching Chromium binary before copying
# `dist/` so code-only edits reuse the cached Chromium layer.
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
RUN node ./node_modules/playwright-core/cli.js install --with-deps chromium \
    && chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}" \
    && rm -rf /var/lib/apt/lists/* /root/.cache /root/.npm

COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/dist ./dist

ENV NODE_ENV=production \
    HOME=/home/zhihu \
    HOST=0.0.0.0 \
    PORT=8090 \
    ZHIHU_BRIDGE_DATA_DIR=/data

USER zhihu

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8090)+'/health').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
