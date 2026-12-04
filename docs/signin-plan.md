# Sign-In Plan — AniList & MyAnimeList (RESEARCH ONLY, NOT IMPLEMENTED)

Status: **planned, deliberately not implemented yet** (user decision, Oct 2026).
This document is the implementation map so the feature can be built without
re-research when the time comes.

## Why both

- **AniList** — our catalog is AniList-ID-native (`/anime/:id` IS the AniList
  id), and the details payload already carries `malId`. AniList's GraphQL API
  is a single endpoint, no REST versioning pain.
- **MyAnimeList (MAL)** — the largest user base; j4a-style sites treat it as
  the second connect option. Our backend already has a MAL client
  (`api-server/src/anivexa/mal/client.ts`) for the MAL data-source mode, but
  it is **public-API only** — the OAuth user flows below are NOT wired.

## 1. AniList OAuth2 (Implicit Grant — simplest, no client secret)

1. Register an application at https://anilist.co/settings/developer →
   `client_id`, redirect URI = our origin + `/auth/anilist/callback`.
2. Button: `Continue with AniList` → redirect to
   `https://anilist.co/api/v2/oauth/authorize?client_id=CLIENT_ID&redirect_uri=REDIRECT&response_type=token`.
3. AniList redirects back with `#access_token=...&expires_in=31536000`
   (1-year token) in the URL fragment. A tiny callback route reads the
   fragment, stores the token, cleans the URL.
4. Token storage: `localStorage` ("anistream.anilist.token") for the raw
   client-side calls; ALSO POST it to our api-server which sets it as an
   HttpOnly cookie if we want server-side mutations later. Prefer
   localStorage + client-side GraphQL calls (same as j4a).
5. Every request: `Authorization: Bearer <token>` header to
   `https://graphql.anilist.co`.
6. User query: `Viewer { id name avatar { large } }`.
7. List mutation: `SaveMediaListEntry(mediaId, status: WATCHING, progress: n,
   score: n)` — fires from the watch page when an episode meaningfully
   completes (reuse the existing `saveToContinueWatching` trigger point +
   the settings' "Auto-update Watch Progress" toggle).
8. Logout: just delete the token (AniList tokens can't be revoked remotely).

**Gotchas**
- Implicit grant is deprecated in OAuth 2.1 but AniList still supports it and
  it's what every anime site uses (no secret in the browser).
- Rate limit: 90 req/min (degraded to 30 when abuse detected).
- Status values: CURRENT, PLANNING, COMPLETED, DROPPED, PAUSED, REPEATING.

## 2. MyAnimeList OAuth2 (Authorization Code + PKCE)

1. Register at https://myanimelist.net/apiconfig → `client_id` (+ optional
   `client_secret`; PKCE lets us skip the secret but MAL's PKCE support is
   inconsistent — plan for **authorization code with secret, exchanged
   server-side**).
2. Button: `Continue with MyAnimeList` → our api-server route
   `GET /api/auth/mal/start` generates `code_verifier` + `code_challenge`
   (S256), stores the verifier in a short-lived cookie, and 302s to
   `https://myanimelist.net/v1/oauth2/authorize?response_type=code&client_id=...&code_challenge=...&redirect_uri=...`.
3. MAL calls back to `/api/auth/mal/callback?code=...`; our server exchanges
   the code at `POST https://myanimelist.net/v1/oauth2/token` with
   `client_id + client_secret + code_verifier` → `access_token` (31 days),
   `refresh_token` (31 days, rolling).
4. Store tokens server-side keyed to OUR session cookie (encrypted like the
   community `anistream_cm` blob — same AES-256-GCM pattern in
   `api-server/src/routes/community.ts`). Auto-refresh via refresh_token on
   401.
5. User info: `GET https://api.myanimelist.net/v2/users/@me?fields=name,picture`.
6. List mutation: `PATCH https://api.myanimelist.net/v2/anime/{mal_id}/my_list_status`
   `{ status: "watching", num_watched_episodes: n, score: n }`.
   **Needs the MAL id** — we already have `anime.malId` in the details
   payload, and `api-server/src/anivexa/core/al-to-mal.js` resolves ids when
   missing.
7. Logout: delete the server-side session binding (MAL has no revoke
   endpoint).

**Gotchas**
- MAL app registration requires a real redirect URI (no localhost in prod).
- `num_watched_episodes` only moves forward server-side (MAL rejects
  regressions silently — guard before PATCH).
- The public "jikan" API cannot write lists — OAuth is mandatory.

## 3. Shared UI + behavior (both providers)

- Settings → "Sync & Integration" cards (already built, currently showing
  "Not connected / Planned") get real states: connected username + avatar,
  "Disconnect" button, and the two sync toggles:
  - *Allow Sync* — master permission.
  - *Auto-update Watch Progress* — pause auto updates without disconnecting.
- Watch page: on meaningful watch (≥ 80 % or episode end) → queue mutation;
  debounce one per episode per session; never second-by-second (matches the
  promise in the settings alert copy).
- Details page: "Add to List" menu item becomes a real modal — status picker
  (Watching / Completed / Planned / Dropped / Paused) + score + progress —
  routed to whichever provider is connected (AniList preferred, MAL
  fallback). Unconnected → today's "Authentication required" toast.
- Favorites stay local-first; when connected, mirror them as
  `SaveMediaListEntry(status: PLANNING)` (AniList) / `plan_to_watch` (MAL) —
  only if the user enables it in settings.
- Header: show avatar + username in the header right cluster (next to the
  search button).

## 4. Effort estimate

- AniList implicit flow + Viewer + SaveMediaListEntry + settings states:
  ~0.5–1 day.
- MAL code exchange + refresh rotation + settings states: ~1 day.
- Shared list modal + watch-progress hooks + avatar header: ~0.5 day.
- Total: ~2.5–3 focused days, no schema changes, no new infra.

## 5. Security notes

- Never store MAL `client_secret` in the frontend bundle — the exchange MUST
  go through our Express api-server.
- AniList implicit tokens live in the URL fragment for one hop — the callback
  route must clear it immediately (history.replaceState).
- All provider calls from the browser go directly to provider domains (no
  secret involved) or through our api-server (MAL only).
