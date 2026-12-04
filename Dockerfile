# ─────────────────────────────────────────────────────────────────────────────
# AniStream — Production Dockerfile (single-container)
# ─────────────────────────────────────────────────────────────────────────────
# Builds the Vite frontend + Express backend into a single Node.js runtime.
# Express serves /api/* routes AND the built static frontend on the same port.
# Works on Render, Railway, Fly.io, plain Docker, anywhere that runs containers.
#
# Build:
#   docker build -t anistream .
#
# Run (local):
#   docker run -p 8080:8080 --env-file .env anistream
#
# Render / Railway: connect repo → auto-detects Dockerfile → set env vars in
# dashboard. Both platforms inject PORT automatically.
#
# Env vars (see .env.example):
#   PORT           — HTTP port (Render/Railway auto-inject; default 8080)
#   BASE_PATH      — Vite base path (almost always "/")
#   WEB_DOMAIN     — Your full site URL, e.g. "https://stream-foo.streams-anex.net"
#                    Used for CORS lockdown. Optional but recommended for prod.
#   EMBED_API_URL  — Origin of YOUR hosted embed/stream API. Defaults to the
#                    original Koyeb URL. Set this if you host the embed API
#                    elsewhere (Koyeb / Railway / your own domain).
#   VITE_API_BASE_URL — If you want the FRONTEND to call a separate API origin
#                       directly (instead of going through this backend's /api),
#                       set this at BUILD time. Leave empty for same-origin.
# ─────────────────────────────────────────────────────────────────────────────

# ── Stage 1: Build frontend (Vite) ──────────────────────────────────────────
FROM node:22-slim AS frontend-builder

# Enable pnpm via corepack (no separate install step)
RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /build

# Copy workspace root files first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./

# Copy all workspace package.json files so pnpm can resolve the workspace graph
COPY anistream/package.json    ./anistream/
COPY api-server/package.json   ./api-server/
COPY lib/api-client-react/package.json  ./lib/api-client-react/
COPY lib/api-spec/package.json          ./lib/api-spec/
COPY lib/api-zod/package.json           ./lib/api-zod/
COPY lib/db/package.json                ./lib/db/
COPY scripts/package.json               ./scripts/

# Install ALL workspace deps in one shot (frozen lockfile = reproducible)
# Note: --ignore-scripts skips postinstall scripts (esbuild binary download)
# which we don't need at install time — esbuild is only used during build.
RUN pnpm install --frozen-lockfile --ignore-scripts || \
    pnpm install --no-frozen-lockfile --ignore-scripts

# Now copy the actual source
COPY anistream/    ./anistream/
COPY api-server/   ./api-server/
COPY lib/          ./lib/
COPY scripts/      ./scripts/

# Build the frontend → anistream/dist/public/
# Vite needs PORT + BASE_PATH env vars (see vite.config.ts).
# VITE_API_BASE_URL is read at BUILD time by src/lib/api.ts — pass through
# as a build arg so the frontend can be configured to call a separate API
# origin (e.g. when the frontend is deployed standalone without backend).
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
# BUILD_ID — the git sha from CI (docker-publish.yml), baked into the
# frontend bundle. Visible on the Settings page footer + a console banner
# + <html data-build>, so anyone can verify WHICH build a device is
# actually running (deploy-freshness / browser-cache checks). See
# anistream/src/lib/build-info.ts.
ARG BUILD_ID="local"
ENV BUILD_ID=$BUILD_ID
ENV PORT=3000
ENV BASE_PATH=/
ENV NODE_ENV=production
RUN pnpm --filter @workspace/anistream run build

# ── Stage 2: Build backend (esbuild) ────────────────────────────────────────
FROM node:22-slim AS backend-builder

RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY anistream/package.json    ./anistream/
COPY api-server/package.json   ./api-server/
COPY lib/api-client-react/package.json  ./lib/api-client-react/
COPY lib/api-spec/package.json          ./lib/api-spec/
COPY lib/api-zod/package.json           ./lib/api-zod/
COPY lib/db/package.json                ./lib/db/
COPY scripts/package.json               ./scripts/

RUN pnpm install --frozen-lockfile --ignore-scripts || \
    pnpm install --no-frozen-lockfile --ignore-scripts

COPY anistream/    ./anistream/
COPY api-server/   ./api-server/
COPY lib/          ./lib/
COPY scripts/      ./scripts/

# Build the backend → api-server/dist/index.mjs
RUN pnpm --filter @workspace/api-server run build

# ── Stage 3: Production runtime ─────────────────────────────────────────────
FROM node:22-slim AS runtime

# Production env defaults (can be overridden at runtime via -e or --env-file)
ENV NODE_ENV=production
ENV PORT=8080
ENV BASE_PATH=/
ENV STATIC_DIR=/app/public
# WEB_DOMAIN  — set to your site URL in .env (for CORS lockdown)
# EMBED_API_URL — set to your own hosted embed API origin in .env
#                 (defaults to the original Koyeb URL if unset)

WORKDIR /app

# ── curl + wget + curl-impersonate for the ReAnime (Date) provider ──────────
# reanime.to sits behind Cloudflare bot detection that judges the TLS
# ClientHello + HTTP/2 fingerprint AND the egress IP. The provider's fetch
# chain (api-server/src/anivexa/providers/reanime.js) tries, in order:
#   1. curl-impersonate-chrome (the BARE 3.3MB BoringSSL binary) with a
#      modest header set (UA Chrome/120 + Referer + Accept JSON). This is
#      the recipe reverse-engineered from a production Render deployment
#      (aniapi2.0) that serves reanime successfully — verified live from
#      BOTH a datacenter-adjacent host and a clean Alibaba-HK egress.
#      IMPORTANT: do NOT switch to the curl_chrome116 WRAPPER — its full
#      2023-era Chrome-116 disguise (cipher list + sec-ch-ua v116 +
#      Sec-Fetch headers) is a KNOWN automation fingerprint that
#      Cloudflare challenges ("Just a moment…"), while the bare binary
#      with default cipher order passes. The wrapper stays installed only
#      as an unused spare.
#   2. curl (OpenSSL hello) — works from some networks (dev, Alibaba HK).
#   3. wget (GnuTLS hello) — a genuinely different fingerprint.
#   4. Node fetch (OpenSSL) — last-resort direct attempt.
#   5. REANIME_RELAY_ORIGIN — deep-fallback relay through an unblocked
#      deployment (should never trigger on Render with strategy 1).
# node:22-slim ships none of the three binaries — without this install the
# Date server 502s inside Docker (Render/Koyeb/Railway) while working on
# dev machines that happen to have curl. ca-certificates keeps the HTTPS
# root store fresh.
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends curl wget ca-certificates zlib1g \
  && rm -rf /var/lib/apt/lists/*

# curl-impersonate v0.6.1 (github.com/lwthiker/curl-impersonate) — install
# the Chrome flavor: the BARE binary (what the provider actually execs —
# see reanime.js strategy 0) plus the curl_chrome116 wrapper (installed as
# a spare, intentionally NOT used by the provider: its full Chrome-116
# disguise is a known-automation fingerprint Cloudflare challenges).
# amd64 (Render/x86) and arm64 (ARM hosts) both have official builds; any
# other architecture skips the install gracefully and the provider chain
# just falls through to plain curl/wget (never breaks the build).
ARG CURL_IMPERSONATE_VER=0.6.1
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) imp="x86_64" ;; \
      arm64) imp="aarch64" ;; \
      *) echo "curl-impersonate: no official build for arch $arch — skipping"; exit 0 ;; \
    esac; \
    curl -fsSL "https://github.com/lwthiker/curl-impersonate/releases/download/v${CURL_IMPERSONATE_VER}/curl-impersonate-v${CURL_IMPERSONATE_VER}.${imp}-linux-gnu.tar.gz" -o /tmp/imp.tar.gz; \
    tar -xzf /tmp/imp.tar.gz -C /usr/local/bin curl-impersonate-chrome curl_chrome116; \
    chmod +x /usr/local/bin/curl-impersonate-chrome /usr/local/bin/curl_chrome116; \
    rm -f /tmp/imp.tar.gz; \
    /usr/local/bin/curl_chrome116 --version

# Copy ONLY the built backend bundle (esbuild bundles ALL deps inline —
# express, cors, pino, etc. are in the 1.4MB index.mjs). The pino worker
# files are also in dist/. No node_modules needed at runtime.
COPY --from=backend-builder /build/api-server/dist         ./dist
COPY --from=backend-builder /build/api-server/package.json ./package.json

# Copy the built frontend (static assets)
COPY --from=frontend-builder /build/anistream/dist/public  ./public

# NO pnpm install needed — esbuild bundles everything into dist/index.mjs.
# This eliminates all catalog/lockfile/workspace resolution issues.

# Healthcheck — hits the API health endpoint. Container is "healthy" once
# Express is up and responding.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 8080

# Run the bundled backend. Express serves /api/* AND static frontend.
CMD ["node", "--enable-source-maps", "dist/index.mjs"]
