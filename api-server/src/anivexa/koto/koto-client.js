// ─────────────────────────────────────────────────────────────────────────────
// KotoPlay data client — the KOTO VERSION's catalog + stream data source.
// @ts-nocheck
//
// KotoPlay (https://kotoplay.to) is an "AniTube"-family site: a JSON data
// API under /data/* powers its client-rendered pages. Every catalog surface
// of this app (home, trending, search, browse, schedule, details, episode
// lists, related/seasons) is served from these endpoints — AniList is no
// longer queried for catalog data.
//
// Endpoints (all GET, no auth, JSON):
//   /data/home                       → home lists (spotlight, trending, …)
//                                      + full cards for every listed id
//   /data/suggest?q=<keyword>        → quick search (cards)
//   /data/browse?page=&type=&genre=  → full-catalog browse (30/page)
//                 &keyword=&year=
//   /data/anime?slug=<slug>          → full anime record + chapters[]
//   /data/cards?ids=<id,id,…>        → card lookup by internal ids
//   /data/schedule                   → airing schedule (airing_at unix sec)
//   /data/servers?chapter=<id>       → per-episode embed links (megaplay)
//
// The embed links are megaplay.buzz/stream/s-2/{s_id}/{sub|dub} pages —
// the SAME Vidstream-family player the relay trick was built for. Server
// names seen in the wild: "Vidstream-2" (plain), "HD-1" (?s=tcdn),
// "HD-2" (?s=bcdn).
//
// ID MODEL — why AniList features keep working:
//   Every KotoPlay anime record carries `ani_id` (the AniList media id)
//   and `mal_id` (MyAnimeList id) — kotoplay's own DB is AniList-mapped.
//   We use `ani_id` as the public id in every card/detail/episode payload
//   (the exact same id space the UI has always navigated with), so the
//   AniList OAuth connection, community comments and the name-card logo
//   all keep working unchanged. Cards WITHOUT a positive ani_id are
//   excluded from catalog surfaces (rare) so every card the UI shows is a
//   valid AniList id.
//
//   For watch-time resolution (anilistId → kotoplay slug) we keep a
//   permanent mapping cache. Cold resolution: AniZip gives us the
//   titles + mal_id for an AniList id, we search KotoPlay and match the
//   card whose ani_id (or mal_id) equals the requested id — exact, no
//   fuzzy guessing in the common case.
// ─────────────────────────────────────────────────────────────────────────────

const KOTO = "https://kotoplay.to";
const ANIZIP = "https://api.ani.zip/mappings";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ── Tiny TTL cache (per-path) ────────────────────────────────────────────────
// Catalog surfaces already sit behind the route-level mkSwr caches; this is
// just a short-lived request-dedup so a single cold page load doesn't hit
// kotoplay.to twice for the same document.

const KOTO_TTL = {
  "data/home": 120_000,
  "data/suggest": 300_000,
  "data/browse": 120_000,
  "data/schedule": 120_000,
  "data/anime": 120_000,
  "data/cards": 300_000,
  "data/servers": 600_000,
};

const kotoCache = new Map(); // path → { data, expires }

export async function kotoFetchJson(path, { timeoutMs = 12_000 } = {}) {
  const hit = kotoCache.get(path);
  if (hit && hit.expires > Date.now()) return hit.data;
  const res = await fetch(`${KOTO}/${path}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`KotoPlay HTTP ${res.status} on /${path}`);
  const data = await res.json();
  // Piggyback the episode-thumbnail preview-host refresh on data traffic
  // (cheap timestamp check; the refresh itself is fire-and-forget).
  maybeRefreshPreviewHost();
  const ttl = KOTO_TTL[path.split("?")[0].replace(/^\//, "")] ?? 120_000;
  kotoCache.set(path, { data, expires: Date.now() + ttl });
  return data;
}

// ── Raw endpoint wrappers ─────────────────────────────────────────────────────

export async function kotoHome() {
  return kotoFetchJson("data/home");
}

export async function kotoSuggest(q) {
  return kotoFetchJson(`data/suggest?q=${encodeURIComponent(q)}`);
}

export async function kotoBrowse(params = {}, page = 1) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") usp.set(k, String(v));
  }
  usp.set("page", String(Math.max(1, page)));
  return kotoFetchJson(`data/browse?${usp.toString()}`);
}

export async function kotoSchedule() {
  return kotoFetchJson("data/schedule");
}

export async function kotoAnimeBySlug(slug) {
  return kotoFetchJson(`data/anime?slug=${encodeURIComponent(slug)}`);
}

export async function kotoCards(ids) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  const out = await Promise.all(
    chunks.map((c) => kotoFetchJson(`data/cards?ids=${c.join(",")}`)),
  );
  return out.flatMap((r) => r.anime ?? []);
}

export async function kotoServers(chapterId) {
  return kotoFetchJson(`data/servers?chapter=${encodeURIComponent(chapterId)}`);
}

// ── Episode still thumbnails (KotoPlay's preview CDN) ──────────────────────
// KotoPlay's watch page renders each episode list item with a STILL image:
//
//   <img src="{previewHost}/thumbnail/{s_id}.png?fb={encoded banner}">
//
// where {s_id} is the SAME megaplay stream id the chapter record carries
// (verified live: ep6 → s_id 520099 → thumbnail/520099.png) and ?fb= is the
// image the proxy falls back to when a still doesn't exist yet. The
// preview host is pinned on every KotoPlay page's <html data-at-preview="…">
// attribute (it can rotate), so we refresh it best-effort from the homepage
// — cached for hours; the built-in default covers cold starts and failures.
const KOTO_PREVIEW_HOST_DEFAULT = "https://6z9h2.copperhorizon.world";
let kotoPreviewHost = KOTO_PREVIEW_HOST_DEFAULT;
let previewHostCheckedAt = 0;
const PREVIEW_HOST_TTL = 12 * 60 * 60_000; // re-check at most twice a day
let previewHostBusy = false;

/** Current preview host (module state — refresh runs in the background). */
export function kotoThumbHost() {
  return kotoPreviewHost;
}

/** Best-effort refresh of the preview host from kotoplay's <html> attribute. */
async function refreshPreviewHost() {
  if (previewHostBusy) return;
  previewHostBusy = true;
  try {
    const res = await fetch(`${KOTO}/`, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const html = await res.text();
      const m = html.match(/data-at-preview="(https?:\/\/[^"\s]+)"/i);
      if (m) kotoPreviewHost = m[1].replace(/\/+$/, "");
    }
  } catch {
    /* keep the current host — non-fatal */
  } finally {
    previewHostCheckedAt = Date.now();
    previewHostBusy = false;
  }
}

/** Fire-and-forget preview-host refresh (called from kotoFetchJson). */
function maybeRefreshPreviewHost() {
  if (Date.now() - previewHostCheckedAt > PREVIEW_HOST_TTL) {
    void refreshPreviewHost();
  }
}

/**
 * Episode still thumbnail URL for a chapter — the exact URL KotoPlay's own
 * watch page puts on the episode item (<span class="th"><img …>), keyed by
 * the chapter's s_id with the anime banner as the proxy's fallback image.
 */
export function kotoEpisodeThumb(record, chapter) {
  if (!chapter || !chapter.s_id) return null;
  const fb = record?.background_image ?? record?.poster ?? "";
  const fbParam = fb ? `?fb=${encodeURIComponent(fb)}` : "";
  return `${kotoPreviewHost}/thumbnail/${chapter.s_id}.png${fbParam}`;
}

// ── AniList id → KotoPlay slug mapping ───────────────────────────────────────
// cache: anilistId → { slug, id (koto internal), miss? }
// Permanent on success; short negative TTL so a transient miss doesn't
// poison the mapping for long.

import { getMedia } from "../core/anilist.js";

const ID_MAP = new Map();
const MISS_TTL = 5 * 60_000;

async function anizipLookup(anilistId) {
  try {
    const res = await fetch(`${ANIZIP}?anilist_id=${anilistId}`, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Search KotoPlay for a keyword via BOTH the quick suggest and the full
// catalog keyword browse — union, dedup by slug.
async function searchKotoCards(keyword) {
  if (!keyword) return [];
  const [suggest, browse] = await Promise.allSettled([
    kotoSuggest(keyword),
    kotoBrowse({ keyword }, 1),
  ]);
  const cards = [];
  const seen = new Set();
  for (const src of [suggest, browse]) {
    if (src.status !== "fulfilled") continue;
    for (const c of src.value.anime ?? []) {
      if (c && c.slug && !seen.has(c.slug)) {
        seen.add(c.slug);
        cards.push(c);
      }
    }
  }
  return cards;
}

function normalizeTitle(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Resolve a KotoPlay anime record for an AniList id.
 *
 * Strategy (first hit wins, cached forever):
 *   1. exact ani_id match among search candidates for any of the anime's
 *      titles (AniZip) — deterministic, the common case
 *   2. exact mal_id match (AniZip's mappings.mal_id)
 *   3. normalized-title equality + year/type tiebreak (fuzzy tail)
 *
 * @param {number|string} anilistId
 * @returns {Promise<{card: object, anime: object}|null>} card = kotoplay
 *   catalog card (id/slug/ani_id/mal_id/…), anime = the FULL /data/anime
 *   record (chapters included). Null when KotoPlay doesn't have the anime.
 */
export async function resolveKotoByAnilistId(anilistId) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const cached = ID_MAP.get(id);
  if (cached) {
    if (cached.miss) {
      if (cached.expires > Date.now()) return null;
      ID_MAP.delete(id); // expired negative entry — resolve again
    } else {
      const card = cached;
      const { anime } = await kotoAnimeBySlug(card.slug).catch(() => ({ anime: [] }));
      const full = (anime ?? [])[0];
      return full ? { card, anime: full } : null;
    }
  }

  const zip = await anizipLookup(id);
  const titles = [
    zip?.titles?.en,
    zip?.titles?.["x-jat"],
    ...Object.values(zip?.titles ?? {}),
  ]
    .filter((t) => typeof t === "string" && t.trim())
    .filter((t, i, a) => a.indexOf(t) === i);
  const malId = zip?.mappings?.mal_id ?? null;

  // NEW anime often have NO AniZip titles yet (freshly-mapped, titles still
  // empty) — without a title the KotoPlay keyword search below finds nothing
  // and every server showed “Stream Unavailable” for exactly those anime.
  // Fall back to AniList's OWN titles for the id (getMedia is cached, keyless)
  // so resolution still has a keyword to search with.
  if (titles.length === 0) {
    try {
      const media = await getMedia(id);
      titles.push(
        media?.title?.english,
        media?.title?.romaji,
        media?.title?.native,
        ...(Array.isArray(media?.synonyms) ? media.synonyms : []),
      );
      for (let i = titles.length - 1; i >= 0; i--) {
        const t = titles[i];
        if (typeof t !== "string" || !t.trim() || titles.indexOf(t) !== i) {
          titles.splice(i, 1);
        }
      }
    } catch {
      /* no AniList titles either — the mal_id match below is the last hope */
    }
  }

  const searches = await Promise.all(titles.slice(0, 3).map((t) => searchKotoCards(t).catch(() => [])));
  const cards = [];
  const seen = new Set();
  for (const list of searches) {
    for (const c of list) {
      if (!seen.has(c.slug)) {
        seen.add(c.slug);
        cards.push(c);
      }
    }
  }

  let card =
    cards.find((c) => Number(c.ani_id) === id) ??
    (malId ? cards.find((c) => Number(c.mal_id) === Number(malId)) : null);

  if (!card) {
    // Fuzzy tail — normalized title equality, then loose score.
    const norm = (s) => normalizeTitle(s);
    card =
      cards.find((c) => norm(c.title) === norm(titles[0])) ??
      cards.find((c) => norm(c.title).startsWith(norm(titles[0]))) ??
      cards.find((c) => titles.some((t) => norm(t) === norm(c.title)));
  }

  if (!card || !Number.isFinite(Number(card.ani_id)) || Number(card.ani_id) <= 0) {
    ID_MAP.set(id, { miss: true, expires: Date.now() + MISS_TTL });
    return null;
  }
  ID_MAP.set(id, { ...card, miss: false });
  const { anime } = await kotoAnimeBySlug(card.slug).catch(() => ({ anime: [] }));
  const full = (anime ?? [])[0];
  return full ? { card, anime: full } : null;
}

/** Look up the kotoplay catalog CARD for an AniList id (no /data/anime fetch). */
export async function resolveKotoCardByAnilistId(anilistId) {
  const id = Number(anilistId);
  const cached = ID_MAP.get(id);
  if (cached && !cached.miss) return cached;
  const r = await resolveKotoByAnilistId(id);
  return r ? r.card : null;
}

/** Remember a card's mapping when it flows through any catalog surface. */
export function rememberKotoCard(card) {
  const aniId = Number(card?.ani_id);
  if (!Number.isFinite(aniId) || aniId <= 0) return;
  const prev = ID_MAP.get(aniId);
  if (!prev || prev.miss) ID_MAP.set(aniId, { ...card, miss: false });
}

// ── Shape mappers: KotoPlay records → this app's card/detail shapes ─────────

function mapStatus(status) {
  const s = String(status ?? "").toLowerCase();
  if (s.includes("currently airing")) return "RELEASING";
  if (s.includes("finished")) return "FINISHED";
  if (s.includes("not yet")) return "NOT_YET_RELEASED";
  return null;
}

function mapType(type) {
  const t = String(type ?? "").toUpperCase();
  return ["TV", "MOVIE", "OVA", "ONA", "SPECIAL", "MUSIC"].includes(t) ? t : null;
}

/** KotoPlay "Oct 20, 1999 to ?" → { year, month, day } */
function parseAiredFrom(aired) {
  const m = String(aired ?? "").match(
    /([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})(?:\s+to\s+([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4}))?/,
  );
  if (!m) return { start: null, end: null };
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const start = {
    year: +m[3], month: months.indexOf(m[1]) + 1, day: +m[2],
  };
  const end = m[4] ? { year: +m[6], month: months.indexOf(m[4]) + 1, day: +m[5] } : null;
  return { start, end };
}

function stripHtml(s) {
  return (s ?? "")
    .replace(/<\s*br\s*\/?\s*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// kotoplay's genres/studios/producers are { slug, name } objects — the app's
// card shapes want plain name strings.
function nameList(list) {
  return (list ?? [])
    .map((g) => (typeof g === "string" ? g : (g && g.name) || null))
    .filter(Boolean);
}

/** KotoPlay card → catalog card (the UI's toCard shape). */
export function kotoCardToAlCard(c) {
  rememberKotoCard(c);
  return {
    id: Number(c.ani_id),
    title: c.title ?? "",
    posterUrl: c.poster ?? "",
    type: mapType(c.type),
    year: c.year ?? null,
    color: null,
    score: c.score ? Math.round(Number(c.score) * 10) / 10 : null,
    episodes: c.ep_count ?? c.episodes ?? null,
    status: mapStatus(c.status),
  };
}

/** KotoPlay card → home hero item (rich shape). */
export function kotoCardToHero(c) {
  rememberKotoCard(c);
  return {
    id: Number(c.ani_id),
    title: c.title ?? "",
    type: mapType(c.type),
    year: c.year ?? null,
    status: mapStatus(c.status),
    rating: c.score ? +Number(c.score).toFixed(1) : null,
    description: stripHtml(c.short_description),
    posterUrl: c.poster ?? "",
    bannerUrl: c.background_image ?? c.spotlight_bg ?? null,
    color: null,
    episodes: c.ep_count ?? c.episodes ?? null,
    genres: nameList(c.genres),
  };
}

/**
 * KotoPlay full record → /anime/:id/details shape.
 * `relatedCards`/`seasonCards` are pre-resolved card arrays (via
 * kotoCards()) — resolved by the caller so this stays pure.
 */
export function kotoAnimeToDetails(record, relatedCards = [], seasonCards = []) {
  const a = record;
  rememberKotoCard(a);
  const { start, end } = parseAiredFrom(a.aired);
  const status = mapStatus(a.status);
  const relations = relatedCards.filter((c) => Number(c.ani_id) > 0).map((c) => ({
    id: Number(c.ani_id),
    title: c.title,
    posterUrl: c.poster ?? "",
    color: null,
    relation: "RELATED",
    format: mapType(c.type),
    status: mapStatus(c.status),
    episodes: c.ep_count ?? null,
    year: c.year ?? null,
    score: c.score ? +Number(c.score) : null,
    type: "ANIME",
  }));
  const recommendations = seasonCards.filter((c) => Number(c.ani_id) > 0).map((c) => ({
    id: Number(c.ani_id),
    title: c.title,
    posterUrl: c.poster ?? "",
    color: null,
    format: mapType(c.type),
    status: mapStatus(c.status),
    episodes: c.ep_count ?? null,
    year: c.year ?? null,
    score: c.score ? +Number(c.score) : null,
    genres: nameList(c.genres),
  }));
  // nextAiring: kotoplay exposes schedule_time (unix sec) on the record.
  let nextAiring = null;
  if (status === "RELEASING" && a.schedule_time && Number(a.schedule_time) > Date.now() / 1000) {
    nextAiring = {
      episode: (a.latest_ep ?? a.ep_count ?? 0) + 1,
      airsAt: Number(a.schedule_time) * 1000,
    };
  }
  return {
    id: Number(a.ani_id),
    malId: a.mal_id ? Number(a.mal_id) : null,
    title: a.title ?? "",
    romaji: a.alternative ?? a.title ?? null,
    titleNative: null,
    description: stripHtml(a.description || a.short_description),
    posterUrl: a.poster ?? "",
    bannerUrl: a.background_image ?? a.spotlight_bg ?? null,
    color: null,
    genres: nameList(a.genres),
    type: mapType(a.type),
    year: a.year ?? null,
    status,
    episodeCount: a.ep_count ?? null,
    duration: a.duration ? Number(a.duration) : null,
    rating: a.score ? +Number(a.score).toFixed(1) : null,
    averageScore: a.score ? Math.round(Number(a.score) * 10) : null,
    popularity: a.total_views ?? null,
    favourites: a.likes ?? null,
    season: null,
    country: null,
    startDate: start,
    endDate: end,
    studio: a.studios?.[0]?.name ?? null,
    studios: nameList(a.studios),
    tags: [],
    trailer: null,
    externalLinks: [
      ...(a.mal_id ? [{ site: "MyAnimeList", url: `https://myanimelist.net/anime/${a.mal_id}` }] : []),
      ...(a.ani_id ? [{ site: "AniList", url: `https://anilist.co/anime/${a.ani_id}` }] : []),
    ],
    characters: [], // KotoPlay has no character data — section renders empty
    relations,
    recommendations,
    nextAiring,
  };
}

/** KotoPlay chapters → /anime/:id/episodes shape (KotoPlay episode names). */
export function kotoChaptersToEpisodes(record) {
  const chapters = record?.chapters ?? [];
  return chapters.map((ch) => {
    const num = Number(ch.chapter_number);
    const title = ch.title && !/^Episode\s+\d+$/i.test(ch.title) ? stripHtml(ch.title) : null;
    return {
      id: num,
      number: num,
      title, // KotoPlay's own episode name (omitted when generic)
      thumbnail: kotoEpisodeThumb(record, ch), // KotoPlay's own episode still (s_id-keyed)
      filler: Number(ch.is_filler) === 1,
      airDate: null,
      aired: true, // chapters exist on kotoplay only once available
      airsAt: null,
      hasSub: Number(ch.is_sub) === 1,
      hasDub: Number(ch.is_dub) === 1,
    };
  });
}

/** The anime's display title for a given AniList id (name-card logo source). */
export async function kotoTitleForAnilistId(anilistId) {
  try {
    const card = await resolveKotoCardByAnilistId(anilistId);
    if (card?.title) return { title: card.title, color: null };
  } catch { /* fall through */ }
  return null;
}
