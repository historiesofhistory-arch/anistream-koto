# 🎬 AniStream


> **KOTO VERSION** — all catalog + episode data is scraped from **KotoPlay** (kotoplay.to). AniList stays only as an automatic fallback + the user account connection. Embeds use KotoPlay's own (Vidstream/megaplay) players through the `/koto.to` relay. `DATA_SOURCE=koto` is the default (`anilist` reverts to the original behavior).
Watch anime online — sub, English dub, and **Hindi dub** — built with React + Vite on an Express backend. AniList for metadata, multi-provider streaming with five fruit-named servers, zero proxied video bytes, and an ad-free embed relay.

![React](https://img.shields.io/badge/React-19-blue) ![Vite](https://img.shields.io/badge/Vite-7-purple) ![Express](https://img.shields.io/badge/Express-5-green) ![Docker](https://img.shields.io/badge/Docker-ready-blue) ![Hindi](https://img.shields.io/badge/Dub-Hindi-orange)

**One-click deploy:**

[![Deploy to Render](https://render.com/images/deploy-to-render-btn.svg)](https://render.com/deploy?repo=https://github.com/historiesofhistory-arch/anistream-koto)

> Renders the blueprint in `render.yaml` — free tier works out of the box; every env var has a working default, nothing to configure for a first deploy.

---

## ✨ Features

- **🍇 Five fruit servers** — **Kiwi** ★ (Megaplay default), **Lime** (HD mirror), **Plum** (VidStream), **Pear** (**Hindi dub**), **Date** (ReAnime)
- **🇮🇳 Hindi dub support** — the Pear (VidWish) server appears **only when a Hindi dub actually exists** for the episode (pop-API-gated). Audio picker lists Japanese / English / Hindi across servers and one-tap-switches you to the server that has your language
- **🚫 Zero ads** — megaplay-family embeds route through our `/anichi.to` relay whose URL is on the provider's **free-domain list**, so players load **no ad scripts at all** (verified: no ad-exchange requests fire over HTTPS)
- **🪶 Zero video-byte proxying** — the browser talks to the provider CDN directly through a same-origin iframe relay; the server only ever does metadata lookups (cached 10 min)
- **🏷️ Clearlogo + title-card fallback** — stylized TVDB clearlogo while streams load; when an anime has no clearlogo, the site renders the anime's **name as a crisp vector title card** automatically
- **🔗 AniList sync** — OAuth sign-in (redirect flow) **plus a PIN flow** that works behind gateways which block OAuth callbacks (serverless platforms, session-affinity proxies)
- **📅 Schedule** — weekly airing grid (AniList + optional Miruro merge), IST-friendly
- **🔍 Search** — instant command-palette search (⌘K)
- **📱 Mobile-first** — floating pill nav, responsive everywhere, GPU-friendly scrolling
- **▶️ Smooth watch page** — episode batches, three layouts, hover-prefetch, skip times, countdown pill for next episode

---

## 🚀 Quick Start (Local)

### Prerequisites

- **Node.js 22+**
- **pnpm** — `npm install -g pnpm`

```bash
git clone https://github.com/historiesofhistory-arch/anistream-koto.git
cd anistream-koto
pnpm install

# Build backend + frontend
pnpm --filter @workspace/api-server run build
pnpm --filter @workspace/anistream run build

# Run (serves API + frontend on one port)
PORT=3000 NODE_ENV=development STATIC_DIR=./anistream/dist/public \
node --enable-source-maps ./api-server/dist/index.mjs
```

Open `http://localhost:3000`. Every env var is optional locally — sane defaults everywhere.

### Dev Mode (Hot Reload)

```bash
pnpm --filter @workspace/api-server run dev    # backend
pnpm --filter @workspace/anistream run dev     # Vite (proxies /api)
```

---

## 🌐 Deployment

### Option 1: Render (one click)

Click the **Deploy to Render** button above, or:

1. [render.com](https://render.com) → **New** → **Blueprint**
2. Connect this GitHub repo
3. Render reads `render.yaml` → **Apply**

Works on the **free tier** with zero configuration. For production set `WEB_DOMAIN` (CORS lockdown) and `SESSION_SECRET` (proxy signing) in the dashboard.

### Option 2: GitHub Container Registry (prebuilt image)

Every push to `main` rebuilds the public image via GitHub Actions:

```bash
docker run -p 8080:8080 ghcr.io/historiesofhistory-arch/anistream-koto:latest
```

- Image: `ghcr.io/historiesofhistory-arch/anistream-koto` — tags `latest`, `sha-<commit>`, timestamp
- One container serves the API (`/api/*`) **and** the static frontend on one port
- ⚠️ Don't confuse it with `ghcr.io/historiesofhistory-arch/anistream` (no `-pop`) — that's the **old image from the old repo** and will deploy the old site

### Option 3: Railway

Railway auto-detects the `Dockerfile` + `railway.json`. Deploy from repo, set the same optional env vars.

### Option 4: Docker (any host)

```bash
docker build -t anistream .
docker run -p 8080:8080 \
  -e WEB_DOMAIN=https://your-domain.com \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  anistream
```

### Option 5: Docker Compose

```bash
cp .env.example .env   # fill what you want (all optional)
docker compose up --build
```

---

## ⚙️ Environment Variables

All optional unless noted — the site runs with defaults everywhere.

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | HTTP port | `8080` (auto-injected on Render/Railway) |
| `WEB_DOMAIN` | Your site URL, for CORS lockdown | empty (open CORS in dev) |
| `EMBED_API_URL` | `/pop` stream-lookup API origin (powers Lime + Pear) | public default |
| `EPISODES_API_URL` | Episode metadata + clearlogo API | `https://api.bine.me` |
| `DATA_SOURCE` | Catalog source: `anilist` \| `mal` | `anilist` |
| `MAL_CLIENT_ID` | MAL API client ID (when `DATA_SOURCE=mal`) | empty |
| `ANILIST_CLIENT_ID` / `_SECRET` | AniList OAuth app credentials | empty (sign-in disabled) |
| `ANILIST_REDIRECT_BASE` | Site origin for OAuth redirects | auto-derived per request |
| `PROXY_SECRET` / `SESSION_SECRET` | HMAC signing for proxied HLS URLs | built-in default |
| `CF_WORKER_URL` | Route HLS through your Cloudflare Worker | empty (local proxy) |
| `COMMUNITY_SESSION_KEY` | AES-256-GCM key for community session cookies | dev default |
| `USE_MIRURO_SCHEDULE` | Merge Miruro into the schedule | `true` |
| `MIRURO_API_URL` | Your Miruro instance | public default |
| `REANIME_RELAY_ORIGIN` | Origin of another deployment that CAN reach reanime.to — fixes the Date server on hosts blocked by reanime.to's Cloudflare rules (e.g. Render/AWS). Diagnose with `curl -H "x-anistream-client: 1" https://YOUR-HOST/api/anime/reanime-probe` | empty (4-strategy direct chain) |
| `LOG_LEVEL` | pino level (`info` default) | `info` |

See [`.env.example`](./.env.example) for the fully documented list.

### AniList sign-in setup

1. Create an app at [anilist.co/settings/developer](https://anilist.co/settings/developer)
2. Set the Redirect URI to `https://your-domain.com/api/auth/anilist/callback`
3. Set `ANILIST_CLIENT_ID` + `ANILIST_CLIENT_SECRET` (+ optionally `ANILIST_REDIRECT_BASE`)
4. **Behind a gateway that blocks OAuth redirects?** Set the app's Redirect URI to `https://anilist.co/api/v2/oauth/pin` instead — the frontend automatically switches to the paste-the-PIN dialog and exchanges it via `POST /api/auth/anilist/pin`

---

## 🍇 The Five Servers

| Server | Provider id | Source | Audio |
|--------|-------------|--------|-------|
| **Kiwi** ★ | `core` | Megaplay default player | Japanese sub / English dub |
| **Lime** | `hd` | Megaplay HD-1 mirror (`s-5`) | Japanese sub / English dub |
| **Plum** | `vidstream` | Megaplay `/stream` page | Japanese sub / English dub |
| **Pear** | `vw` | VidWish | Japanese sub / **Hindi dub** — listed only when the episode has one |
| **Date** | `reanime` | ReAnime (flixcloud) | Japanese sub / English dub |

How the ad-free relay works: megaplay-family embeds are wrapped in our `/anichi.to` relay page (same-origin iframe, `referrerpolicy="unsafe-url"`). The relay URL contains `anichi.to`, which is on megaplay's **free-domain list** (`megaplay.buzz/domains` → `f_d`) — the player then loads **zero** ad scripts. No ad exchange, no VAST, no popunders. The server never proxies video bytes; the browser hits the provider CDN directly.

---

## 🏗️ Architecture

```
anistream/
├── anistream/                 # Frontend (React 19 + Vite 7)
│   ├── src/pages/             # Home, Watch, Details, Search, Browse, Schedule, Settings
│   ├── src/components/        # AnimeCard, RowSlider, Layout, AniList PIN dialog, cmdk search
│   └── src/lib/               # anilist sync, settings, continue-watching, favorites
├── api-server/                # Backend (Express 5, esbuild-bundled)
│   ├── src/routes/            # anime, auth (OAuth + PIN), community, proxy, health
│   ├── src/anivexa/
│   │   ├── providers/         # core, hdmega, vidstream, vidwish (Hindi), reanime, …
│   │   ├── core/              # pop-fetcher, proxy-sign, smartcache, AniList/TVDB helpers
│   │   └── stream-handler.js  # provider registry + fruit labels + fallback policy
│   └── app.ts                 # /anichi.to relay + static serving
├── Dockerfile                 # 3-stage build → single runtime image (no node_modules!)
├── docker-compose.yml
├── render.yaml                # Render blueprint
├── railway.json
└── .github/workflows/         # GHCR image build on push to main
```

---

## 📡 API Endpoints (highlights)

| Endpoint | Description |
|----------|-------------|
| `GET /api/health` | Health check |
| `GET /api/home` | Homepage data (hero, rows) |
| `GET /api/anime/:id/details` | Details (AniList or MAL per `DATA_SOURCE`) |
| `GET /api/anime/:id/episodes` | Episode list + thumbnails |
| `GET /api/anime/:id/logo` | Clearlogo URL — falls back to generated title card |
| `GET /api/anime/:id/logo.svg` | Server-rendered title card (anime name as image) |
| `GET /api/anime/:id/stream/:epNum?lang=&provider=` | Stream URL (`lang`: `sub`/`dub`/`hin`) |
| `GET /api/anime/:id/audio-options/:epNum?provider=` | Real per-episode audio tracks |
| `GET /api/anime/:id/audio-options/:epNum/find-provider?code=` | Which server has a language |
| `GET /api/auth/anilist/pin-start` · `POST /api/auth/anilist/pin` | AniList PIN flow |
| `GET /api/schedule?date=&tz=` | Weekly schedule |

Stream/audio endpoints require the lightweight `X-Anistream-Client: 1` header (bundled frontend sends it automatically).

---

## 🎨 Watch-page loading logo

1. Clearlogo from the episodes API → TVDB fallback
2. **New:** no logo anywhere → the anime's **name**, server-rendered as a bold two-line title card with the anime's own accent color (`/api/anime/:id/logo.svg`)
3. Same left-to-right wipe-reveal animation in all cases

---

## 🛠️ Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19, Vite 7, TypeScript, Tailwind CSS 4, Framer Motion, cmdk |
| Backend | Express 5, TypeScript, esbuild, pino |
| Data | AniList, TVDB, episodes API, AniSkip, Miruro (optional), MAL (optional) |
| Deploy | Docker, GHCR, Render, Railway |

---

## 📝 License

MIT — feel free to use, modify, and distribute.

---

## ⚠️ Disclaimer

This site does not store any files on its server. All contents are provided by non-affiliated third parties. For educational purposes only.
