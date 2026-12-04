import { Router }      from "express";
import type { Request, Response } from "express";
import { useMalForCatalog, useKotoForCatalog } from "../anivexa/mal/source-switch.js";
import * as MalClient   from "../anivexa/mal/client.js";
import {
  malNodesToCards, malNodesToHeroes, malNodeToDetails,
  malRelatedToSeasons, fetchMalDetailsByAnilistId,
} from "../anivexa/mal/mapper.js";
import { registerSwr, setPopularWarmer, type SwrMirror } from "../lib/catalog-mirror.js";
import { alIsBackground } from "../lib/al-priority.js";
import { fallbackDetails, fallbackSearchCards, fallbackTrending } from "../lib/fallback-sources.js";
// @ts-ignore — plain-JS KotoPlay data client (types via koto-client.d.ts)
import * as koto from "../anivexa/koto/koto-client.js";

const router = Router();

// ─────────────────────────────────────────────────────────────────────────────
// HTTP helpers
// ─────────────────────────────────────────────────────────────────────────────

const ANILIST = "https://graphql.anilist.co";
const KITSU   = "https://kitsu.app/api/edge";
const ARM_URL = "https://relations.yuna.moe/api/ids";
const ANISKIP = "https://api.aniskip.com/v2";
const UA      = "Mozilla/5.0 (compatible; AniStream/1.0)";

// ── Episode metadata + clear-logo source ───────────────────────────────────
// Defaults to api.bine.me — same shape just4anime had (AniList id → TVDB
// clearlogo + per-episode thumbnails), but with richer per-episode data
// (multiple image quality variants, simkl_id, tvdb season/episode).
// Override via the EPISODES_API_URL env var if you self-host.
const EPISODES_API_URL = (process.env.EPISODES_API_URL || "https://api.bine.me")
  .replace(/\/+$/, ""); // strip trailing slash(es)

async function alQuery<T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  attempt = 0,
  quick = false,
): Promise<T> {
  // TEST HOOK (2026-11-02): force every AniList query to fail instantly so
  // the MAL/Jikan/Kitsu fallback chain can be proven end-to-end with AniList
  // fully "down" while it is actually reachable. ANILIST_OFFLINE=1.
  if (process.env.ANILIST_OFFLINE === "1") {
    throw new Error("AniList offline (ANILIST_OFFLINE=1 test hook)");
  }
  // ── AniList egress shaping (2026-10-10, "requests went down" fix) ─────────
  // AniList hard-limits at 90 req/min per IP. A burst of uncached catalog
  // misses (cold cache, crawl, many users landing at once) used to blow past
  // that ceiling → 429s → thrown errors → "site doesn't load". The mkSwr
  // caches keep steady-state egress near zero; this token bucket keeps the
  // residual uncached burst UNDER the ceiling so AniList never rate-limits
  // us in the first place (the j4a/big-site approach — shape your own
  // egress instead of absorbing their 429s). Bucket: 30-token burst,
  // refilled at 0.75/s → sustained ~45 req/min, half the limit. FIFO queue
  // for waiters so nothing starves. A rare 429 still retries honoring
  // Retry-After, and transient network errors get one quick retry.
  const gate = alAcquire();
  if (gate) await gate;
  let res: Response;
  try {
    res = await fetch(ANILIST, {
      method:  "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body:    JSON.stringify({ query, variables }),
      // HARD TIMEOUT (2026-10-11, the "5-minute skeleton" fix): AniList
      // stalls used to leave this fetch pending indefinitely — the page
      // held its skeleton forever because nothing ever errored. 9 s is
      // ~3× a healthy AniList round-trip; on abort the existing retry /
      // serve-stale / 502 paths take over and the frontend flips to its
      // error card instead of an infinite loader.
      signal: AbortSignal.timeout(9_000),
    });
  } catch (e) {
    if (attempt < 1) {
      await new Promise((r) => setTimeout(r, 600));
      return alQuery<T>(query, variables, attempt + 1, quick);
    }
    throw e;
  }
  if (res.status === 429 && attempt < 2) {
    // QUICK mode (optional enhancement data — episodes nextAiring, season
    // chain hops): a 429 means AniList is degraded; failing fast (<1 s)
    // lets the caller's own fallback path take over instead of parking the
    // request for a 12–20 s Retry-After ladder ×2 retries.
    if (quick) throw new Error("AniList 429 (quick mode — no retry)");
    // Honor Retry-After when AniList sends it (measured: they send ~12s,
    // matching x-ratelimit-reset), otherwise exponential backoff. Cap the
    // honor at 30 s so a bogus huge header can never freeze a route.
    const ra = Number(res.headers.get("Retry-After"));
    const waitMs = Math.min(30, Number.isFinite(ra) && ra > 0 ? ra : 6 * (attempt + 1)) * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
    return alQuery<T>(query, variables, attempt + 1, quick); // re-enters the bucket
  }
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
  const json = (await res.json()) as { data: T; errors?: { message: string }[] };
  if (json.errors?.length) throw new Error(`AniList: ${json.errors[0]!.message}`);
  return json.data;
}

// ── Token bucket internals (module-level: ONE limiter shared by every
//    alQuery call in this file, regardless of route). ────────────────────────
const AL_BUCKET_CAP  = 12;    // burst capacity (2026-11-02: AniList limit is now 30 req/min —
                                 // x-ratelimit-limit:30, measured. A 30-token burst instantly
                                 // spends the WHOLE minute's budget → self-inflicted 429s.
                                 // 12 keeps cold-burst egress under the ceiling.)
const AL_BUCKET_RATE = 0.45;  // tokens refilled per second (~27 req/min sustained — safely under
                                 // AniList's degraded 30/min limit. 45/min (old) EXCEEDED it, which
                                 // is why search hit 429s and waited 12-20s on retry-after.)
let alTokens        = AL_BUCKET_CAP;
let alLastRefill    = Date.now();
// USER waiters jump the queue (see alPump): a page load must never sit
// behind a sync-worker burst. (2026-10-11 "details page is slow" fix —
// measured 13–30 s cold /details queued behind a sync pass at 0.75 tok/s.)
let alWaiters: Array<{ go: () => void; user: boolean }> = [];
let alTimer: ReturnType<typeof setTimeout> | null = null;

function alRefill(): void {
  const now = Date.now();
  alTokens = Math.min(AL_BUCKET_CAP, alTokens + ((now - alLastRefill) / 1000) * AL_BUCKET_RATE);
  alLastRefill = now;
}

function alPump(): void {
  while (alWaiters.length > 0) {
    alRefill();
    if (alTokens < 1) break;
    // USER requests first — background (sync worker) traffic yields every
    // contested token, so a cold details/episodes page load waits at most
    // one refill tick (~1.3 s worst case) instead of a whole sync pass.
    const idx = alWaiters.findIndex((w) => w.user);
    const w   = idx >= 0 ? alWaiters.splice(idx, 1)[0]! : alWaiters.shift()!;
    alTokens -= 1;
    w.go();
  }
  if (alWaiters.length > 0 && alTimer === null) {
    const needMs = Math.max(25, ((1 - alTokens) / AL_BUCKET_RATE) * 1000);
    alTimer = setTimeout(() => { alTimer = null; alPump(); }, needMs);
  }
}

/** Returns null when a token was available immediately, else a Promise that
 *  resolves once this caller has been granted one. USER callers are tagged
 *  so alPump() can grant them tokens ahead of background (sync) waiters. */
function alAcquire(): Promise<void> | null {
  alRefill();
  if (alTokens >= 1) { alTokens -= 1; return null; }
  const user = !alIsBackground();
  return new Promise<void>((resolve) => {
    alWaiters.push({ go: resolve, user });
    alPump();
  });
}

// ── ARM → Kitsu ID lookup (MAL ID as source — more reliable than AniList ID) ─

interface KitsuEp {
  number:    number;
  title:     string | null;
  thumbnail: string | null;
  airdate:   string | null; // "YYYY-MM-DD"
}

async function armKitsuId(malId: number): Promise<number | null> {
  try {
    const r = await fetch(`${ARM_URL}?source=myanimelist&id=${malId}`, {
      headers: { "User-Agent": UA },
    });
    if (!r.ok) return null;
    const d = await r.json() as { kitsu?: number } | null;
    return d?.kitsu ?? null;
  } catch { return null; }
}

// Fetches ALL Kitsu episodes for a given kitsu anime ID in parallel.
// Kitsu max page size = 20; no rate limits on the public API.
async function fetchKitsuEps(kitsuId: number): Promise<Map<number, KitsuEp>> {
  const PAGE = 20;
  const map  = new Map<number, KitsuEp>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parse = (raw: any): KitsuEp => ({
    number:    raw?.attributes?.number ?? 0,
    title:     raw?.attributes?.canonicalTitle ?? null,
    thumbnail: raw?.attributes?.thumbnail?.original ?? null,
    airdate:   raw?.attributes?.airdate ?? null,
  });

  const first = await fetch(
    `${KITSU}/anime/${kitsuId}/episodes?page[limit]=${PAGE}&page[offset]=0`,
    { headers: { "User-Agent": UA, Accept: "application/vnd.api+json" } },
  ).then((r) => (r.ok ? r.json() : null)).catch(() => null) as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    meta: { count: number }; data: any[];
  } | null;

  if (!first) return map;
  for (const e of first.data ?? []) {
    const ep = parse(e);
    if (ep.number) map.set(ep.number, ep);
  }

  const total = first.meta?.count ?? 0;
  if (total <= PAGE) return map;

  const pages = Math.ceil(total / PAGE) - 1;
  const rest  = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      fetch(
        `${KITSU}/anime/${kitsuId}/episodes?page[limit]=${PAGE}&page[offset]=${(i + 1) * PAGE}`,
        { headers: { "User-Agent": UA, Accept: "application/vnd.api+json" } },
      ).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ),
  );
  for (const p of rest) {
    for (const e of p?.data ?? []) {
      const ep = parse(e);
      if (ep.number) map.set(ep.number, ep);
    }
  }

  return map;
}

// ─────────────────────────────────────────────────────────────────────────────
// In-memory stale-while-revalidate cache
// ─────────────────────────────────────────────────────────────────────────────
// The instances also expose peek/seed/keys so the catalog mirror
// (lib/catalog-mirror.ts) can warm-boot them from disk and refresh the
// catalog surfaces on a timer — see that file for the resilience model.
//
// FRESHNESS MODEL (2026-10-13 "old site showed only old anime" fix):
// Anime data splits into two very different freshness classes:
//   • AIRING (status RELEASING / NOT_YET_RELEASED, or has a future
//     nextAiringEpisode) — new episodes drop weekly, episode counts and
//     airing countdowns change constantly. These entries get SHORT TTLs
//     (60–120 s) so a new episode shows up within a minute of it dropping.
//   • FINISHED — the data is effectively immutable. Long TTLs (15–30 min
//     server-side) with zero staleness risk.
// A fetcher opts an individual entry into the short class by returning an
// SwrEnvelope with __swrTtlMs/__swrSwrMs overrides (see getDetails /
// getEpisodes below). Everything else keeps the factory defaults.

interface SwrEntry<T> {
  data:  T;
  at:    number;
  ttlMs: number;
  swrMs: number;
}

/** Optional envelope a fetcher can return to override TTL/SWR windows
 *  for that single cache entry (airing-anime freshness — see above). */
interface SwrEnvelope<T> {
  __swrTtlMs?: number;
  __swrSwrMs?: number;
  data:       T;
}

/** Wrap a fetcher result with per-entry freshness overrides. */
function swrFresh<T>(data: T, ttlMs: number, swrMs: number): SwrEnvelope<T> {
  return { __swrTtlMs: ttlMs, __swrSwrMs: swrMs, data };
}

function isSwrEnvelope<T>(d: unknown): d is SwrEnvelope<T> {
  return !!d && typeof d === "object" && "__swrTtlMs" in (d as object);
}

function mkSwr<T>(
  ttlMs:   number,
  swrMs:   number,
  fetcher: (key: string) => Promise<T>,
  maxEntries = 4096,
): SwrMirror<T> {
  const store    = new Map<string, SwrEntry<T>>();
  const inflight = new Map<string, Promise<T>>();

  function schedule(key: string): Promise<T> {
    if (inflight.has(key)) return inflight.get(key)!;
    const p = fetcher(key)
      .then((d) => {
        if (isSwrEnvelope<T>(d)) {
          store.set(key, {
            data:  d.data,
            at:    Date.now(),
            ttlMs: d.__swrTtlMs ?? ttlMs,
            swrMs: d.__swrSwrMs ?? swrMs,
          });
          return d.data;
        }
        store.set(key, { data: d, at: Date.now(), ttlMs, swrMs });
        return d;
      })
      .catch((e) => {
        const c = store.get(key);
        if (c) return c.data; // serve stale on error
        throw e;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  const inst = (async (key: string): Promise<T> => {
    const now = Date.now();
    const c   = store.get(key);
    if (c && now - c.at < c.ttlMs) {
      if (now - c.at > c.swrMs) schedule(key); // background revalidate
      return c.data;
    }
    // Entry store hard cap (FIFO evict) so unbounded key spaces (browse
    // filter permutations) can never grow the cache without limit.
    if (!c && store.size >= maxEntries && !inflight.has(key)) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    return schedule(key);
  }) as SwrMirror<T>;

  inst.peek = (key: string) => {
    const c = store.get(key);
    return c ? { data: c.data, at: c.at } : undefined;
  };
  inst.seed = (key: string, data: T, at = Date.now()) => {
    store.set(key, { data, at, ttlMs, swrMs });
  };
  inst.keys = () => [...store.keys()];
  return inst;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared cache-control policy for CDN/edge + browser caching
// ─────────────────────────────────────────────────────────────────────────────
// Same formula just4anime.online uses: max-age (browser) kept SHORT so a
// reload always revalidates quickly; s-maxage (shared edge, e.g. Cloudflare
// cache rule) tuned per freshness class; stale-while-revalidate +
// stale-if-error (24 h) so a request NEVER fails just because the origin or
// AniList is slow/down — the edge/browser serves the last good copy while
// refreshing in the background. Staleness ceiling = s-maxage (60 s for
// airing lists) — the exact opposite of the "only shows old anime" bug.

function setCacheCtl(res: Response, maxAgeSec: number, sMaxAgeSec: number): void {
  res.set(
    "Cache-Control",
    `public, max-age=${maxAgeSec}, s-maxage=${sMaxAgeSec}, ` +
    `stale-while-revalidate=86400, stale-if-error=86400`,
  );
}

/** Freshness classes used across catalog routes. */
const CC = {
  airingList:   { maxAge: 30, sMaxAge: 60 },   // episodes of airing anime
  airingPage:   { maxAge: 60, sMaxAge: 120 },  // details/browse/home/schedule
  settled:      { maxAge: 300, sMaxAge: 1800 }, // finished anime, season chain
  slowCatalog:  { maxAge: 300, sMaxAge: 900 },  // trending / upcoming
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// AniList shape helpers
// ─────────────────────────────────────────────────────────────────────────────

interface AlMedia {
  id:           number;
  idMal?:       number | null;
  title?:       { english?: string | null; romaji?: string | null; native?: string | null } | null;
  coverImage?:  { extraLarge?: string | null; large?: string | null; color?: string | null } | null;
  bannerImage?: string | null;
  description?: string | null;
  genres?:      string[] | null;
  format?:      string | null;
  status?:      string | null;
  averageScore?: number | null;
  seasonYear?:  number | null;
  episodes?:    number | null;
  startDate?:   { year?: number | null } | null;
  studios?:     { nodes: { name: string }[] } | null;
  type?:        string | null;
  relations?:   {
    edges: {
      relationType: string;
      node: AlMedia;
    }[];
  } | null;
}

function cover(m: AlMedia): string {
  return m.coverImage?.extraLarge ?? m.coverImage?.large ?? "";
}

function title(m: AlMedia): string {
  return m.title?.english ?? m.title?.romaji ?? "";
}

function stripHtml(s: string | null | undefined): string {
  // Closing block tags (<br>, </p>, </div>…) become spaces so words from
  // separate AniList markup blocks don't jam together after stripping.
  return (s ?? "")
    .replace(/<\s*br\s*\/?\s*>/gi, " ")
    .replace(/<\s*\/\s*(p|div|li|h[1-6])\s*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function currentSeason(): { season: string; year: number } {
  const mo = new Date().getMonth() + 1;
  const yr = new Date().getFullYear();
  const s  = mo <= 3 ? "WINTER" : mo <= 6 ? "SPRING" : mo <= 9 ? "SUMMER" : "FALL";
  return { season: s, year: yr };
}

// Returns the season AFTER the given one (used by MAL home for "Coming Soon").
// Season names match AniList format (uppercase): WINTER, SPRING, SUMMER, FALL.
function currentSeasonAfter(season: string, year: number): { season: string; year: number } {
  const order = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const idx = order.indexOf(season.toUpperCase());
  if (idx < 0) return currentSeason();
  const nextIdx = (idx + 1) % 4;
  const nextYear = nextIdx === 0 ? year + 1 : year;
  return { season: order[nextIdx], year: nextYear };
}


// ─────────────────────────────────────────────────────────────────────────────
// KOTOPLAY CATALOG SOURCE — helpers (this version's default data source)
// ─────────────────────────────────────────────────────────────────────────────
// All catalog surfaces first scrape KotoPlay (kotoplay.to /data/*, see
// anivexa/koto/koto-client.js); on failure each route falls back to the
// original AniList path, so the site still renders while kotoplay.to is
// down. KotoPlay records carry ani_id (AniList) + mal_id; cards without a
// positive ani_id are skipped so every id the UI navigates with stays
// AniList-valid — that is what keeps the AniList connection, community
// comments and the name-card logo working unchanged.

/** /data/home payload → internal-id → card lookup. */
function kotoHomeMap(home: koto.KotoHome): Map<number, koto.KotoCard> {
  const byId = new Map<number, koto.KotoCard>();
  for (const c of home.anime ?? []) byId.set(Number(c.id), c);
  return byId;
}

/** Internal ids from a home list → cards WITH a positive ani_id. */
function kotoHomeListCards(
  byId: Map<number, koto.KotoCard>,
  ids: number[] | undefined,
): koto.KotoCard[] {
  return (ids ?? [])
    .map((id) => byId.get(Number(id)))
    .filter((c): c is koto.KotoCard => !!c && Number(c.ani_id) > 0);
}

/**
 * KotoPlay /data/home → this app's /home shape (hero + sections).
 * Section titles are the tab-bound titles the home page's Explore/Most rows
 * look up ("Currently Airing", "Trending Now", "Top Rated All Time",
 * "Coming Soon", "Most Popular", "Most Favorited") — see pages/home.tsx.
 */
async function buildKotoHome(): Promise<{
  hero: ReturnType<typeof koto.kotoCardToHero>[];
  sections: { title: string; items: ReturnType<typeof koto.kotoCardToAlCard>[] }[];
}> {
  const [home, topRated] = await Promise.all([
    koto.kotoHome(),
    koto.kotoBrowse({ sort: "score" }, 1).catch(() => ({ anime: [] as koto.KotoCard[] })),
  ]);
  const byId = kotoHomeMap(home);
  const cards = (ids: number[] | undefined) =>
    kotoHomeListCards(byId, ids).map((c) => koto.kotoCardToAlCard(c));
  const l = (key: string) => home.lists?.[key];

  let hero = kotoHomeListCards(byId, l("spotlight")).map((c) => koto.kotoCardToHero(c));
  if (hero.length === 0) hero = kotoHomeListCards(byId, l("trending")).map((c) => koto.kotoCardToHero(c));

  const sections: { title: string; items: ReturnType<typeof koto.kotoCardToAlCard>[] }[] = [
    { title: "Trending Now",       items: cards(l("trending")) },
    { title: "Currently Airing",   items: cards(l("updated_sub")) },
    { title: "Top Rated All Time", items: (topRated.anime ?? []).filter((c) => Number(c.ani_id) > 0).map((c) => koto.kotoCardToAlCard(c)) },
    { title: "Coming Soon",        items: cards(l("upcoming")) },
    { title: "Most Popular",       items: cards(l("top_month")) },
    { title: "Most Favorited",     items: cards(l("top_week")) },
    { title: "Latest Episodes",    items: cards(l("latest_episode")) },
    { title: "New Dubbed",         items: cards(l("updated_dub")) },
    { title: "New Releases",      items: cards(l("new_release")) },
    { title: "Newly Added",        items: cards(l("new_added")) },
    { title: "Just Completed",     items: cards(l("just_completed")) },
  ].filter((s) => s.items.length > 0);

  return { hero, sections };
}

/** KotoPlay suggest (+browse keyword fallback) → search card list. */
async function buildKotoSearch(q: string): Promise<ReturnType<typeof koto.kotoCardToAlCard>[]> {
  const seen = new Set<number>();
  const out: koto.KotoCard[] = [];
  const add = (list: koto.KotoCard[]) => {
    for (const c of list) {
      const kid = Number(c.id);
      if (!seen.has(kid) && Number(c.ani_id) > 0) {
        seen.add(kid);
        out.push(c);
      }
    }
  };
  add((await koto.kotoSuggest(q)).anime ?? []);
  if (out.length === 0) add((await koto.kotoBrowse({ keyword: q }, 1)).anime ?? []);
  return out.map((c) => koto.kotoCardToAlCard(c));
}

/** KotoPlay schedule_time → this app's nextAiring shape. */
function kotoNextAiring(record: koto.KotoAnime): { episode: number; airsAt: number } | null {
  const st = Number(record.schedule_time ?? 0);
  if (st * 1000 <= Date.now()) return null;
  return {
    episode: (Number(record.latest_ep ?? record.ep_count ?? 0) || 0) + 1,
    airsAt:  st * 1000,
  };
}

/** KotoPlay season cards → /seasons shape (id = ani_id, AniList-valid). */
function buildKotoSeasons(anilistId: number, cards: koto.KotoCard[]) {
  return cards
    .filter((c) => Number(c.ani_id) > 0)
    .map((c) => {
      const card = koto.kotoCardToAlCard(c);
      return { ...card, isCurrent: card.id === anilistId };
    });
}

/** KotoPlay /data/schedule → Mon–Sun week shape in the requested timezone. */
async function buildKotoSchedule(dateParam: string, tz: string) {
  const sched = await koto.kotoSchedule();
  // Schedule items carry only kotoplay's internal id — resolve full cards
  // (with ani_id) via /data/cards so every schedule row is AniList-valid.
  const itemIds = [...new Set((sched.items ?? []).map((i) => Number(i.id)))];
  const cards = itemIds.length ? await koto.kotoCards(itemIds) : [];
  const byKotoId = new Map<number, koto.KotoCard>();
  for (const c of cards) byKotoId.set(Number(c.id), c);

  const mondayMidnightLocal = getMondayMidnightLocal(dateParam, tz);
  const sundayEndLocal      = mondayMidnightLocal + 7 * 24 * 60 * 60 * 1000 - 1000;

  const dateFmt    = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz });
  const weekdayFmt = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: tz });
  const timeFmt    = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: tz });

  interface ScheduleItem { id: number; title: string; posterUrl: string; episode: number; time: string; aired: boolean; type: "sub" | "dub" }
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const dayMoment = mondayMidnightLocal + i * 24 * 60 * 60 * 1000;
    return {
      day:      weekdayFmt.format(new Date(dayMoment)),
      dayIndex: i,
      date:     dateFmt.format(new Date(dayMoment)),
      items:    [] as ScheduleItem[],
    };
  });

  const itemsByDate = new Map<string, ScheduleItem[]>();
  const now = Date.now();
  for (const it of sched.items ?? []) {
    const card = byKotoId.get(Number(it.id));
    const id = Number(card?.ani_id ?? 0);
    if (!id || id <= 0) continue;
    const dt = new Date(Number(it.airing_at) * 1000);
    const dateStr = dateFmt.format(dt);
    if (!itemsByDate.has(dateStr)) itemsByDate.set(dateStr, []);
    itemsByDate.get(dateStr)!.push({
      id,
      title:      card?.title ?? it.title,
      posterUrl:  card?.poster ?? "",
      episode:    Number(it.episode) || 0,
      time:       timeFmt.format(dt),
      aired:      Number(it.airing_at) * 1000 < now,
      // KotoPlay categorizes every schedule row as SUB or DUB — carried
      // through so the schedule UI can filter/badge exactly like kotoplay.to.
      type:       it.type === "dub" ? "dub" : "sub",
    });
  }
  for (const day of weekDays) {
    const items = itemsByDate.get(day.date);
    if (items) day.items = items;
  }

  return {
    schedule:  weekDays,
    weekStart: dateFmt.format(new Date(mondayMidnightLocal)),
    weekEnd:   dateFmt.format(new Date(sundayEndLocal)),
    timezone:  tz,
    source:    "koto",
  };
}

// toCard — basic catalog card (kept for endpoints that only need the core
// fields). NOTE: color/score/episodes are included when the upstream query
// selects them (optional-chained so queries without them still map fine).
const toCard = (m: AlMedia) => ({
  id:       m.id,
  title:    title(m),
  posterUrl: cover(m),
  type:     m.format ?? null,
  year:     m.seasonYear ?? null,
  color:    m.coverImage?.color ?? null,
  score:    m.averageScore ?? null,
  episodes: m.episodes ?? null,
  status:   m.status ?? null,
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /home
// ─────────────────────────────────────────────────────────────────────────────

const HOME_Q = `
query($season: MediaSeason, $year: Int) {
  hero: Page(page: 1, perPage: 8) {
    media(type: ANIME, sort: TRENDING_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge large color } bannerImage
      description(asHtml: false) genres format status averageScore episodes seasonYear
    }
  }
  popular: Page(page: 1, perPage: 20) {
    media(type: ANIME, sort: POPULARITY_DESC, isAdult: false, format: TV) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  favorite: Page(page: 1, perPage: 20) {
    media(type: ANIME, sort: FAVOURITES_DESC, isAdult: false, format: TV) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  topRated: Page(page: 1, perPage: 20) {
    media(type: ANIME, sort: SCORE_DESC, isAdult: false, format: TV, status: FINISHED) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  airing: Page(page: 1, perPage: 20) {
    media(type: ANIME, season: $season, seasonYear: $year, sort: POPULARITY_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  movies: Page(page: 1, perPage: 20) {
    media(type: ANIME, format: MOVIE, sort: POPULARITY_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  upcoming: Page(page: 1, perPage: 20) {
    media(type: ANIME, status: NOT_YET_RELEASED, sort: POPULARITY_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  action: Page(page: 1, perPage: 20) {
    media(type: ANIME, genre_in: ["Action"], sort: TRENDING_DESC, isAdult: false, format: TV) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  romance: Page(page: 1, perPage: 20) {
    media(type: ANIME, genre_in: ["Romance"], sort: SCORE_DESC, isAdult: false, format: TV) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
  fantasy: Page(page: 1, perPage: 20) {
    media(type: ANIME, genre_in: ["Fantasy"], sort: TRENDING_DESC, isAdult: false, format: TV) {
      id title { english romaji } coverImage { extraLarge color } format status averageScore episodes seasonYear
    }
  }
}`;

interface HomeData {
  hero:     { media: AlMedia[] };
  popular:  { media: AlMedia[] };
  favorite: { media: AlMedia[] };
  topRated: { media: AlMedia[] };
  airing:   { media: AlMedia[] };
  movies:   { media: AlMedia[] };
  upcoming: { media: AlMedia[] };
  action:   { media: AlMedia[] };
  romance:  { media: AlMedia[] };
  fantasy:  { media: AlMedia[] };
}

// Home is an "airing page": heroes/sections track currently-airing
// anime and new releases. TTL 2 min + 1-min SWR window = a new anime
// appears within ~2 minutes while steady-state traffic still never waits
// (background revalidation only).
const getHome = mkSwr<unknown>(2 * 60_000, 60_000, async () => {
  const { season, year } = currentSeason();
  const d = await alQuery<HomeData>(HOME_Q, { season, year });
  return {
    hero: d.hero.media.map((m) => ({
      id:          m.id,
      title:       title(m),
      type:        m.format ?? null,
      year:        m.seasonYear ?? null,
      status:      m.status ?? null,
      rating:      m.averageScore ? +(m.averageScore / 10).toFixed(1) : null,
      description: stripHtml(m.description),
      posterUrl:   cover(m),
      bannerUrl:   m.bannerImage ?? null,
      color:       m.coverImage?.color ?? null,
      episodes:    m.episodes ?? null,
      genres:      m.genres ?? [],
    })),
    sections: [
      { title: "Trending Now",      items: d.hero.media.map(toCard) },
      { title: "Most Popular",      items: d.popular.media.map(toCard) },
      { title: "Most Favorited",    items: d.favorite.media.map(toCard) },
      { title: "Currently Airing",  items: d.airing.media.map(toCard) },
      { title: "Top Rated All Time",items: d.topRated.media.map(toCard) },
      { title: "Action & Adventure",items: d.action.media.map(toCard) },
      { title: "Romance",           items: d.romance.media.map(toCard) },
      { title: "Fantasy & Magic",   items: d.fantasy.media.map(toCard) },
      { title: "Movies",            items: d.movies.media.map(toCard) },
      { title: "Coming Soon",       items: d.upcoming.media.map(toCard) },
    ],
  };
});

// Catalog mirror: home is the landing surface — background-synced every
// 15 min and persisted, so cold boots and AniList outages serve last-known-good.
registerSwr("home", getHome, { sync: true, defaultKeys: ["home"], maxPersist: 2 });

router.get("/home", async (_req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    if (useKotoForCatalog()) {
      try {
        setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
        return res.json(await buildKotoHome());
      } catch (e) {
        console.error("[home] KotoPlay failed, falling back", e);
      }
    }

    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // When DATA_SOURCE=mal, build the home page from MAL's ranking + season APIs.
    // Returns the EXACT same response shape as the AniList version (so the
    // frontend code doesn't change at all).
    if (useMalForCatalog()) {
      const { season, year } = currentSeason();
      // MAL season names are lowercase ("winter"|"spring"|"summer"|"fall")
      const malSeason = season.toLowerCase();

      const [hero, popular, topRated, airing, movies, action, romance, fantasy] = await Promise.all([
        MalClient.malRanking("bypopularity", 8),       // hero = most popular
        MalClient.malRanking("bypopularity", 20),     // popular section
        MalClient.malRanking("all", 20),               // top rated (by score)
        MalClient.malSeason(year, malSeason, 20),       // currently airing
        MalClient.malRanking("movie", 20),              // movies
        MalClient.malRanking("favorite", 20),           // placeholder for action (MAL has no genre filter on rankings)
        MalClient.malRanking("favorite", 20),           // placeholder for romance
        MalClient.malRanking("favorite", 20),           // placeholder for fantasy
      ]);

      // Build hero items (richer shape — needs description, genres, banner, rating)
      const heroItems = await malNodesToHeroes(hero);
      // Build card arrays for each section (MAL ID → AniList ID translation)
      const [
        popularCards, topRatedCards, airingCards, movieCards,
        actionCards, romanceCards, fantasyCards,
      ] = await Promise.all([
        malNodesToCards(popular),
        malNodesToCards(topRated),
        malNodesToCards(airing),
        malNodesToCards(movies),
        malNodesToCards(action),
        malNodesToCards(romance),
        malNodesToCards(fantasy),
      ]);

      // For the "upcoming" section, fetch next season
      const nextSeason = currentSeasonAfter(season, year);
      const upcomingMal = await MalClient.malSeason(nextSeason.year, nextSeason.season.toLowerCase(), 20);
      const upcomingCards = await malNodesToCards(upcomingMal);

      return res.json({
        hero: heroItems,
        sections: [
          { title: "Trending Now",       items: heroItems.map((h) => ({ id: h.id, title: h.title, posterUrl: h.posterUrl, type: h.type, year: h.year })) },
          { title: "Most Popular",       items: popularCards },
          { title: "Currently Airing",   items: airingCards },
          { title: "Top Rated All Time", items: topRatedCards },
          { title: "Action & Adventure",items: actionCards },
          { title: "Romance",            items: romanceCards },
          { title: "Fantasy & Magic",   items: fantasyCards },
          { title: "Movies",             items: movieCards },
          { title: "Coming Soon",         items: upcomingCards },
        ],
      });
    }

    // ── ANILIST DATA SOURCE (default) ───────────────────────────────────────────
    // HOME RESILIENCE (2026-11-02): home's TTL is only 2 min, so between sync
    // passes most requests land in mkSwr's revalidate path — which BLOCKS on
    // AniList's 429 retry ladder (12–40 s when degraded). Race 4 s: a cached
    // (disk-seeded on boot) copy serves IMMEDIATELY; revalidation continues
    // in the background and the next request gets the fresh one.
    setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
    const homeD = await Promise.race([
      getHome("home"),
      new Promise<{ __timeout: true }>((r) => setTimeout(() => r({ __timeout: true }), 4_000)),
    ]);
    if ((homeD as { __timeout?: true }).__timeout) {
      const stale = getHome.peek("home");
      if (stale) return res.json(stale.data);
      return res.json(await getHome("home")); // cold miss: same inflight promise
    }
    res.json(homeD);
  } catch (e) {
    console.error("[home]", e);
    // If MAL fails, try AniList as a fallback so the page never goes blank
    if (useMalForCatalog()) {
      try {
        console.warn("[home] MAL failed, falling back to AniList");
        setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
        return res.json(await getHome("home"));
      } catch (e2) {
        console.error("[home] AniList fallback also failed", e2);
      }
    }
    res.status(502).json({ error: "Failed to load home data" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/trending
// ─────────────────────────────────────────────────────────────────────────────

const TREND_Q = `query {
  Page(page: 1, perPage: 20) {
    media(type: ANIME, sort: TRENDING_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge } format status seasonYear
    }
  }
}`;

const getTrending = mkSwr<unknown>(10 * 60_000, 5 * 60_000, async () => {
  const d = await alQuery<{ Page: { media: AlMedia[] } }>(TREND_Q);
  return { items: d.Page.media.map(toCard) };
});
registerSwr("trending", getTrending, { sync: true, defaultKeys: ["t"], maxPersist: 2 });

router.get("/anime/trending", async (_req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    if (useKotoForCatalog()) {
      try {
        const home = await koto.kotoHome();
        const byId = kotoHomeMap(home);
        const ids = home.lists?.trending?.length ? home.lists.trending : home.lists?.top_day;
        const items = kotoHomeListCards(byId, ids).map((c) => koto.kotoCardToAlCard(c));
        if (items.length) {
          setCacheCtl(res, CC.slowCatalog.maxAge, CC.slowCatalog.sMaxAge);
          return res.json({ items, source: "koto" });
        }
        console.warn("[trending] KotoPlay returned no trending list — falling back");
      } catch (e) {
        console.error("[trending] KotoPlay failed, falling back", e);
      }
    }

    // Same resilience shape as details/search (2026-11-02): race the possibly
    // slow revalidation — stale serves immediately; a cold miss during an
    // AniList outage falls to the MAL → Jikan → Kitsu fallback chain.
    setCacheCtl(res, CC.slowCatalog.maxAge, CC.slowCatalog.sMaxAge);
    const d = await Promise.race([
      getTrending("t"),
      new Promise<{ __timeout: true }>((r) => setTimeout(() => r({ __timeout: true }), 4_000)),
    ]);
    if (!(d as { __timeout?: true }).__timeout) return res.json(d);

    const stale = getTrending.peek("t");
    if (stale) {
      setCacheCtl(res, 30, 60);
      return res.json(stale.data);
    }
    const fb = await fallbackTrending();
    if (fb) {
      setCacheCtl(res, 30, 120);
      return res.json({ items: fb.items, source: `${fb.source}-fallback` });
    }
    res.status(503).json({ error: "Trending is busy — try again in a moment" });
  } catch {
    // AniList threw outright — stale, then the fallback chain.
    const stale = getTrending.peek("t");
    if (stale) {
      setCacheCtl(res, 30, 60);
      return res.json(stale.data);
    }
    try {
      const fb = await fallbackTrending();
      if (fb) {
        setCacheCtl(res, 30, 120);
        return res.json({ items: fb.items, source: `${fb.source}-fallback` });
      }
    } catch { /* fall through */ }
    res.status(502).json({ error: "Failed to load trending" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/search?q=
// ─────────────────────────────────────────────────────────────────────────────

const SEARCH_Q = `query($q: String) {
  Page(page: 1, perPage: 20) {
    media(type: ANIME, search: $q, isAdult: false) {
      id title { english romaji } coverImage { extraLarge color } description(asHtml: false)
      format status averageScore episodes seasonYear
    }
  }
}`;

router.get("/anime/search", async (req: Request, res: Response) => {
  const q = ((req.query.q as string) ?? "").trim();
  if (!q) return void res.json({ results: [] });
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    if (useKotoForCatalog()) {
      try {
        const results = await buildKotoSearch(q);
        setCacheCtl(res, 60, 120);
        return res.json({ results, source: "koto" });
      } catch (e) {
        console.error("[search] KotoPlay failed, falling back", e);
      }
    }

    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // Search MAL + map results back to AniList card shape (translates IDs).
    if (useMalForCatalog()) {
      try {
        const malResults = await MalClient.malSearch(q, 20);
        const cards = await malNodesToCards(malResults);
        return res.json({ results: cards });
      } catch (e) {
        console.error("[search] MAL failed, falling back to AniList", e);
        // fall through to AniList
      }
    }

    // ── ANILIST DATA SOURCE (default) ───────────────────────────────────────────
    // SEARCH RESILIENCE (2026-11-02, the "search is a tortoise" fix):
    // AniList's limit is degraded to 30 req/min (x-ratelimit-limit:30,
    // measured) and every search used to be a LIVE query — a 429 meant the
    // user waited 12-20 s (retry-after) staring at an empty palette.
    // Three layers now:
    //   1. getSearch mkSwr (5 min TTL / 2 min SWR, 512-entry cap) — repeat
    //      and trending searches are ~1 ms memory hits that never touch
    //      AniList; a failed refresh serves the stale copy (built into mkSwr).
    //   2. A 4 s route-level race: if the entry is already cached (even
    //      stale), serve it IMMEDIATELY while the refresh happens in the
    //      background — the user never waits for a revalidation.
    //   3. MAL fallback (only if MAL_CLIENT_ID is configured): when AniList
    //      is fully rate-limited/down AND we have nothing cached, MAL's
    //      official API (10 req/s — 20× AniList's current limit) answers.
    const d = await Promise.race([
      getSearch(q),
      new Promise<{ __timeout: true }>((r) => setTimeout(() => r({ __timeout: true }), 4_000)),
    ]) as AlMedia[] | { __timeout: true };

    if ((d as { __timeout?: true }).__timeout) {
      const stale = getSearch.peek(q);
      if (stale) {
        setCacheCtl(res, 30, 60);
        return res.json({ results: (stale.data as AlMedia[]).map(mapSearchResult) });
      }
      // MAL → Jikan → Kitsu: the first healthy leg answers (Jikan and Kitsu
      // need NO key — the no-MAL_CLIENT_ID replacement path).
      const fb = await fallbackSearchCards(q);
      if (fb) return res.json({ results: fb.cards, source: `${fb.source}-fallback` });
      return res.status(503).json({ error: "Search is busy — try again in a moment" });
    }

    // Rich search results for the command-palette UI: synopsis + status +
    // score + cover color alongside the core card fields.
    setCacheCtl(res, 60, 120);
    res.json({
      results: (d as AlMedia[]).map(mapSearchResult),
    });
  } catch (e) {
    // Last-chance fallback when AniList threw outright (429 storm / outage):
    // MAL → Jikan → Kitsu, first healthy leg wins.
    if (!useMalForCatalog()) {
      try {
        const fb = await fallbackSearchCards(q);
        if (fb) return res.json({ results: fb.cards, source: `${fb.source}-fallback` });
      } catch { /* fall through */ }
    }
    console.error("[search]", e);
    res.status(502).json({ error: "Search failed" });
  }
});

/** AniList media → palette result card (synopsis included). */
function mapSearchResult(m: AlMedia) {
  return {
    ...toCard(m),
    description: stripHtml(m.description ?? ""),
  };
}

// Search cache: 5 min fresh / 2 min SWR / 512 recent queries capped. The key
// space is unbounded (free text) so the cap bounds memory; FIFO evict keeps
// the most recent 512. registerSwr persists the top 128 to the disk mirror
// so cold boots start with the community's favorite searches warm.
const getSearch = mkSwr<unknown>(5 * 60_000, 2 * 60_000, async (q: string) => {
  const d = await alQuery<{ Page: { media: AlMedia[] } }>(SEARCH_Q, { q });
  return d.Page.media;
}, 512);
registerSwr("search", getSearch, { maxPersist: 128 });

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/schedule?date=YYYY-MM-DD&tz=Asia/Kolkata
//
// Returns the Mon–Sun week containing `date` (defaults to today), with all
// airing schedules grouped by day in the requested timezone.
//
// DATA SOURCE — 2-tier fallback:
//
//   TIER 1 (OPTIONAL ADDON): SCHEDULE_API_URL env var
//     If set (e.g., SCHEDULE_API_URL=https://your-miruro-instance.example.com),
//     the backend fetches airing data from that REST API instead of AniList
//     GraphQL. The API must return JSON with results[] where each item has:
//       { id, title: { english, romaji }, coverImage: { extraLarge },
//         nextAiringEpisode: { episode, airingAt, timeUntilAiring } }
//     This is compatible with the miruro/AniList-style API format.
//
//   TIER 2 (DEFAULT FALLBACK): AniList GraphQL
//     Uses the SCHED_Q query to fetch airingSchedules for the week range.
//     This is the original implementation, always available.
//
// If TIER 1 fails (network error, bad response, no data), the backend
// silently falls back to TIER 2. The site is never affected by addon failures.
//
// Response shape:
//   {
//     schedule: [{ day, dayIndex, date, items: [{id, title, posterUrl, episode, time, aired}] }],
//     weekStart: "YYYY-MM-DD",
//     weekEnd:   "YYYY-MM-DD",
//     timezone:  "Asia/Kolkata",
//     source:    "addon" | "anilist",
//   }
// ─────────────────────────────────────────────────────────────────────────────

const SCHED_Q = `query($s: Int, $e: Int, $page: Int) {
  Page(page: $page, perPage: 50) {
    airingSchedules(airingAt_greater: $s, airingAt_lesser: $e, sort: TIME) {
      episode airingAt
      media { id title { english romaji } coverImage { extraLarge } format }
    }
  }
}`;

interface AiringEntry {
  episode:  number;
  airingAt: number;
  media:    AlMedia;
}

// Fetch ALL airing schedules for a week range — paginated.
// AniList caps perPage at 50 for airingSchedules, so we fetch multiple pages.
// A typical week has ~100-150 episodes, so 3 pages (150 items) is enough.
async function fetchAllAiringSchedules(s: number, e: number): Promise<AiringEntry[]> {
  const all: AiringEntry[] = [];
  for (let page = 1; page <= 3; page++) {
    const d = await alQuery<{ Page: { airingSchedules: AiringEntry[] } }>(SCHED_Q, { s, e, page });
    const eps = d.Page.airingSchedules;
    all.push(...eps);
    if (eps.length < 50) break; // last page
  }
  return all;
}

// Returns the offset in minutes from UTC for `tz` at the given moment.
// Used to compute week boundaries that respect the user's local timezone.
function tzOffsetMinutes(unixMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(unixMs));
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? "0";
  const y = +get("year"), mo = +get("month"), d = +get("day");
  let h = +get("hour");
  if (h === 24) h = 0; // some environments return "24" for midnight in hour12:false
  const mi = +get("minute"), s = +get("second");
  const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
  return Math.round((asUTC - unixMs) / 60000);
}

// Returns Monday 00:00 (in target TZ) as a unix ms timestamp, given any date
// string (YYYY-MM-DD) within the target week.
function getMondayMidnightLocal(dateStr: string, tz: string): number {
  // Parse input as noon UTC to avoid DST edge cases around midnight.
  const any = new Date(`${dateStr}T12:00:00Z`);

  // Get weekday of `any` in target TZ (so we know how many days to subtract).
  const weekdayStr = new Intl.DateTimeFormat("en-US", {
    weekday: "short", timeZone: tz,
  }).format(any);
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dow = weekdays.indexOf(weekdayStr);
  if (dow < 0) throw new Error(`Could not determine weekday for ${dateStr}`);
  const daysToSubtract = (dow + 6) % 7; // Mon=0, Tue=1, ..., Sun=6

  // Monday (same moment in UTC, just shifted by whole days).
  const mondayUtc = new Date(any);
  mondayUtc.setUTCDate(mondayUtc.getUTCDate() - daysToSubtract);

  // Time-of-day of `mondayUtc` as seen in target TZ, in minutes past midnight.
  const timeParts = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, timeZone: tz,
  }).formatToParts(mondayUtc);
  const get = (t: string) => timeParts.find(p => p.type === t)?.value ?? "0";
  let h = +get("hour");
  if (h === 24) h = 0;
  const m = +get("minute"), s = +get("second");
  const minutesPastMidnight = h * 60 + m + s / 60;

  // Monday 00:00 in target TZ = mondayUtc - minutesPastMidnight.
  return mondayUtc.getTime() - minutesPastMidnight * 60 * 1000;
}

const SCHEDULE_DAY_NAMES = [
  "Monday", "Tuesday", "Wednesday", "Thursday",
  "Friday", "Saturday", "Sunday",
];

// Per-week SWR cache. The cache key embeds the date + tz so different weeks
// and different timezones are cached independently. Past weeks are stable so
// the cache is essentially permanent for them; current/future weeks revalidate
// every 15 min for new episode announcements.
// Schedule is time-of-day sensitive (episodes flip to "aired" as the clock
// passes their slot) — short TTL so the page is never half-an-hour behind.
const getSchedule = mkSwr<unknown>(2 * 60_000, 60_000, async (key: string) => {
  // key format: "schedule|YYYY-MM-DD|Asia/Kolkata"
  const [, dateParam, tz] = key.split("|");
  if (!dateParam || !tz) throw new Error("Bad schedule cache key");

  // Validate tz (will throw on invalid timezone names).
  Intl.DateTimeFormat("en-US", { timeZone: tz });

  // Compute Monday 00:00 and Sunday 23:59:59 in target TZ.
  const mondayMidnightLocal = getMondayMidnightLocal(dateParam, tz);
  const sundayEndLocal      = mondayMidnightLocal + 7 * 24 * 60 * 60 * 1000 - 1000;
  const s = Math.floor(mondayMidnightLocal / 1000);
  const e = Math.floor(sundayEndLocal / 1000);

  // Precompute formatters (shared between both data sources)
  const dateFmt    = new Intl.DateTimeFormat("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz,
  });
  const weekdayFmt = new Intl.DateTimeFormat("en-US", {
    weekday: "long", timeZone: tz,
  });
  const timeFmt    = new Intl.DateTimeFormat("en-US", {
    hour: "numeric", minute: "2-digit", hour12: true, timeZone: tz,
  });

  interface ScheduleItem {
    id:        number;
    title:     string;
    posterUrl: string;
    episode:   number;
    time:      string;
    aired:     boolean;
  }
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const dayMoment = mondayMidnightLocal + i * 24 * 60 * 60 * 1000;
    return {
      day:      weekdayFmt.format(new Date(dayMoment)),
      dayIndex: i,
      date:     dateFmt.format(new Date(dayMoment)),
      items:    [] as ScheduleItem[],
    };
  });

  const itemsByDate = new Map<string, ScheduleItem[]>();
  const now = Date.now();

  // Helper: add an airing entry to the correct day bucket
  function addScheduleItem(anilistId: number, animeTitle: string, posterUrl: string, episode: number, airingAtSec: number) {
    const dt = new Date(airingAtSec * 1000);
    const dateStr = dateFmt.format(dt);
    if (!itemsByDate.has(dateStr)) itemsByDate.set(dateStr, []);
    itemsByDate.get(dateStr)!.push({
      id:        anilistId,
      title:     animeTitle,
      posterUrl: posterUrl,
      episode:   episode,
      time:      timeFmt.format(dt),
      aired:     airingAtSec * 1000 < now,
    });
  }

  // ── TIER 1 (OPTIONAL): Miruro API — PRIMARY source ───────────────────────
  // If USE_MIRURO_SCHEDULE=true, Miruro is the PRIMARY schedule source.
  // Miruro's API only returns nextAiringEpisode (upcoming episodes that
  // haven't aired yet). It does NOT have past episodes that already aired.
  //
  // To get the FULL week (past + upcoming), we:
  //   1. Fetch ALL upcoming episodes from Miruro (fast, paginated REST API)
  //   2. Fetch ALL episodes for the week from AniList (past + upcoming)
  //   3. Merge: Miruro items take priority (more accurate nextAiringEpisode data)
  //   4. Deduplicate by animeId-episode
  //
  // If Miruro fails completely → source = 'anilist' (AniList only, full week)
  // If Miruro works → source = 'miruro' (primary, AniList fills gaps silently)
  //
  // The site is never affected — if Miruro is down, AniList takes over.
  const MIRURO_API_BASE = (process.env.MIRURO_API_URL || "https://miruro-api-original.onrender.com").replace(/\/+$/, "");
  const useMiruro = process.env.USE_MIRURO_SCHEDULE === "true";
  let source = "anilist";
  const existingKeys = new Set<string>();

  if (useMiruro) {
    try {
      // Fetch all Miruro pages for the week range (upcoming only)
      let page = 1;
      let pastWeek = false;
      let miruroCount = 0;

      while (!pastWeek && page <= 15) {
        const res = await fetch(`${MIRURO_API_BASE}/schedule?page=${page}`, {
          headers: { "User-Agent": UA, "Accept": "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`miruro HTTP ${res.status}`);
        const json = await res.json() as {
          results?: Array<{
            id: number;
            title: { english?: string | null; romaji?: string | null };
            coverImage: { extraLarge?: string | null; large?: string | null };
            nextAiringEpisode?: { episode: number; airingAt: number; timeUntilAiring: number } | null;
          }>;
          hasNextPage?: boolean;
        };
        if (!json.results?.length) break;

        for (const item of json.results) {
          const na = item.nextAiringEpisode;
          if (!na || !na.airingAt) continue;
          if (na.airingAt >= s && na.airingAt <= e) {
            const key = `${item.id}-${na.episode}`;
            if (!existingKeys.has(key)) {
              existingKeys.add(key);
              miruroCount++;
              addScheduleItem(
                item.id,
                item.title.english ?? item.title.romaji ?? "Unknown",
                item.coverImage.extraLarge ?? item.coverImage.large ?? "",
                na.episode,
                na.airingAt,
              );
            }
          } else if (na.airingAt > e) {
            pastWeek = true;
            break;
          }
        }

        if (!json.hasNextPage) break;
        page++;
      }

      if (miruroCount > 0) {
        source = "miruro";
      }
    } catch {
      // Miruro failed — fall back to AniList for everything
      source = "anilist";
    }
  }

  // ── TIER 2: AniList GraphQL — fills gaps (past episodes) ─────────────────
  // ALWAYS fetched to fill in past episodes that Miruro doesn't have.
  // When USE_MIRURO_SCHEDULE=false: AniList provides ALL episodes (full week).
  // When USE_MIRURO_SCHEDULE=true: AniList fills in PAST episodes only.
  // Deduplicate: skip items already added by Miruro.
  {
    const allSchedules = await fetchAllAiringSchedules(s, e);
    for (const a of allSchedules) {
      const key = `${a.media.id}-${a.episode}`;
      if (!existingKeys.has(key)) {
        addScheduleItem(a.media.id, title(a.media), cover(a.media), a.episode, a.airingAt);
      }
    }
  }

  // Attach each day's items.
  for (const day of weekDays) {
    const items = itemsByDate.get(day.date);
    if (items) day.items = items;
  }

  // For the frontend's "Week of <start> – <end>" header.
  const weekStart = dateFmt.format(new Date(mondayMidnightLocal));
  const weekEnd   = dateFmt.format(new Date(sundayEndLocal));

  return {
    schedule: weekDays,
    weekStart,
    weekEnd,
    timezone: tz,
    source,
  };
});

// Schedule keys are per-week-per-tz; sync only the weeks users actually
// request (most recent 6) plus whatever the disk mirror re-seeded.
registerSwr("schedule", getSchedule, { sync: true, maxSyncKeys: 6, maxPersist: 12 });

router.get("/anime/schedule", async (req: Request, res: Response) => {
  try {
    const tz      = (req.query.tz as string)   || "Asia/Kolkata";
    const rawDate = (req.query.date as string) || "";

    // Validate timezone FIRST — before we use it to compute the default date.
    // Intl.DateTimeFormat throws RangeError on unknown tz names.
    try {
      Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      return res.status(400).json({ error: `Invalid timezone: ${tz}` });
    }

    // Default to today (in target TZ) if no date supplied.
    const dateParam = rawDate ||
      new Intl.DateTimeFormat("en-CA", {
        year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz,
      }).format(new Date());

    // Validate date format.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      return res.status(400).json({ error: `Invalid date format: ${dateParam}. Use YYYY-MM-DD.` });
    }

    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    // kotoplay's schedule covers a ~3-week window around today; weeks
    // fully outside it render empty days (kotoplay's own site behaves
    // the same way). Any failure falls back to AniList below.
    if (useKotoForCatalog()) {
      try {
        setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
        return res.json(await buildKotoSchedule(dateParam, tz));
      } catch (e) {
        console.error("[schedule] KotoPlay failed, falling back to AniList", e);
      }
    }

    setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
    res.json(await getSchedule(`schedule|${dateParam}|${tz}`));
  } catch (e) {
    console.error("[schedule]", e);
    res.status(502).json({ error: "Failed to load schedule" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/logo  +  /anime/:id/logo.svg — the NAME CARD (KOTO VERSION)
// ─────────────────────────────────────────────────────────────────────────────
//
// KOTO VERSION (user spec: "remove the logo loading"): the watch page's
// loading overlay no longer loads TVDB/clear-logo images at all. The JSON
// /logo endpoint ALWAYS hands the frontend the generated name-card route —
// the anime's own name rendered as a compact SVG (auto-wrapped to at most
// two lines, so long titles compress neatly). The watch page displays it
// with the exact same wipe-reveal overlay as before — UI unchanged, only
// the image source swapped.
//
// The title for the name card comes from KotoPlay's own catalog record for
// the id (instant once the card has flowed through any catalog surface);
// AniList remains as a last-resort title lookup for deep links to anime
// kotoplay.to doesn't carry.

const J4A_API = EPISODES_API_URL + "/api/episodes";

// ── Fallback title-card generator ───────────────────────────────────────────
// Renders the anime's title as an SVG "logo" (served from
// /anime/:id/logo.svg). Used ONLY when no clearlogo exists — the JSON
// /logo endpoint hands the frontend this route's URL and the frontend
// treats it like any other image (no frontend changes needed).
// (User spec: "when clearlogo is missing, fill the gap with the anime's
// name" — real logos are completely unaffected.)
//
// Design: bold sans-serif, auto-wrapped to at most 2 lines, white with a
// soft drop shadow, optional accent underline in the anime's own AniList
// cover color. <img>-embedded SVGs cannot use page fonts, so we use the
// system sans-serif stack — each device renders it with its native bold
// face (SF/Roboto/Segoe), which looks intentional on every platform.
const LOGO_TITLE_Q = `query($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    title { english romaji native }
    coverImage { color }
  }
}`;

interface FallbackTitleInfo { title: string; color: string | null }

const fallbackTitleCache = new Map<number, FallbackTitleInfo | null>();

async function getFallbackTitle(anilistId: number): Promise<FallbackTitleInfo | null> {
  const cached = fallbackTitleCache.get(anilistId);
  if (cached !== undefined) return cached;
  let info: FallbackTitleInfo | null = null;
  // PRIMARY: KotoPlay's own title for this AniList id (the koto mapping
  // cache hits instantly once the card has flowed through any catalog
  // surface — home/search/details all seed it).
  try {
    const t = await koto.kotoTitleForAnilistId(anilistId);
    if (t?.title) info = { title: t.title, color: null };
  } catch {
    info = null;
  }
  // LAST RESORT: AniList title lookup (deep links to anime kotoplay lacks).
  if (!info) {
    try {
      const d = await alQuery<{
        Media: {
          title: { english?: string | null; romaji?: string | null; native?: string | null } | null;
          coverImage?: { color?: string | null } | null;
        } | null;
      }>(LOGO_TITLE_Q, { id: anilistId });
      const t = d.Media?.title;
      const title = t?.english?.trim() || t?.romaji?.trim() || t?.native?.trim() || "";
      if (title) {
        info = { title, color: d.Media?.coverImage?.color?.trim() || null };
      }
    } catch {
      info = null;
    }
  }
  fallbackTitleCache.set(anilistId, info);
  return info;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Rough width estimate for bold sans text (avg glyph ≈ 0.58 em) so we can
// wrap without a measurement engine.
function wrapTitle(title: string, maxUnits: number): string[] {
  const clean = title.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  // Single line fits → done.
  if (clean.length <= maxUnits) return [clean];
  // Try to break near the middle on a space for balanced 2 lines.
  const mid = Math.floor(clean.length / 2);
  let breakAt = -1;
  for (let i = mid; i >= Math.floor(maxUnits * 0.4); i--) {
    if (clean[i] === " ") { breakAt = i; break; }
  }
  if (breakAt < 0) {
    for (let i = mid + 1; i < Math.min(clean.length - 1, mid + Math.floor(maxUnits * 0.6)); i++) {
      if (clean[i] === " ") { breakAt = i; break; }
    }
  }
  if (breakAt > 0) {
    const l1 = clean.slice(0, breakAt).trim();
    let l2 = clean.slice(breakAt).trim();
    if (l2.length > maxUnits) l2 = l2.slice(0, maxUnits - 1).trimEnd() + "…";
    return [l1, l2];
  }
  // No space to break on — hard truncate.
  return [clean.slice(0, maxUnits - 1) + "…"];
}

function buildTitleCardSvg(title: string, accent: string | null): string {
  const lines = wrapTitle(title, 22);
  const lineH = 64;
  const fontSize = lines.length > 1 ? 46 : 54;
  const width = Math.min(
    640,
    Math.max(180, Math.round(Math.max(...lines.map((l) => l.length)) * fontSize * 0.58 + 48)),
  );
  const height = lines.length * lineH + (accent ? 26 : 12);
  const texts = lines
    .map(
      (line, i) =>
        `<text x="${width / 2}" y="${(i + 1) * lineH - 8}" text-anchor="middle" font-size="${fontSize}" font-weight="800" font-family="'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif" letter-spacing="0.5" fill="#f8fafc" filter="url(#sh)">${escapeXml(line)}</text>`,
    )
    .join("");
  const accentBar = accent
    ? `<rect x="${width / 2 - 34}" y="${height - 20}" width="68" height="4" rx="2" fill="${escapeXml(accent)}"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(title)}">
<defs><filter id="sh" x="-20%" y="-20%" width="140%" height="160%">
<feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000" flood-opacity="0.55"/>
</filter></defs>
${texts}${accentBar}
</svg>`;
}

// ── Fallback title-card route ────────────────────────────────────────────────
// Serves the generated SVG with long-lived cache headers (titles never
// change). Never throws — worst case it serves a minimal placeholder so
// the <img> never breaks.
router.get("/anime/:id/logo.svg", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return void res.status(400).json({ error: "Invalid anime ID" });
  }
  try {
    const info = await getFallbackTitle(id);
    const svg = info
      ? buildTitleCardSvg(info.title, info.color)
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96"><circle cx="48" cy="48" r="10" fill="#f8fafc"/></svg>`;
    res
      .status(200)
      .set("Content-Type", "image/svg+xml; charset=utf-8")
      .set("Cache-Control", "public, max-age=86400")
      .send(svg);
  } catch (e) {
    console.error("[logo.svg]", e);
    res.status(502).end();
  }
});

router.get("/anime/:id/logo", (_req: Request, res: Response) => {
  // KOTO VERSION: no TVDB/clear-logo lookup at all — the name card IS the
  // logo (user spec). Same response shape as always, so the watch page's
  // loading overlay code is untouched.
  res.json({ logoUrl: `/api/anime/${_req.params.id}/logo.svg`, source: "koto-name" });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/details
// ─────────────────────────────────────────────────────────────────────────────

const DETAILS_Q = `query($id: Int) {
  Media(id: $id, type: ANIME) {
    id idMal
    title { english romaji native }
    coverImage { extraLarge large color }
    bannerImage
    description(asHtml: false)
    genres format status episodes duration averageScore
    season seasonYear
    startDate { year month day }
    endDate { year month day }
    popularity favourites
    countryOfOrigin
    nextAiringEpisode { episode timeUntilAiring }
    studios(isMain: true) { nodes { name } }
    tags { name rank isGeneralSpoiler }
    trailer { id site }
    externalLinks { site url }
    characters(sort: [ROLE, RELEVANCE], perPage: 14) {
      edges {
        role
        voiceActors(language: JAPANESE) { id name { full } image { large } }
        node { id name { full } image { large } }
      }
    }
    relations {
      edges {
        relationType(version: 2)
        node {
          id type title { english romaji } coverImage { extraLarge large color }
          format status seasonYear episodes averageScore
        }
      }
    }
    recommendations(sort: RATING_DESC, perPage: 24) {
      nodes {
        mediaRecommendation {
          id type title { english romaji } coverImage { extraLarge large color }
          format status seasonYear episodes averageScore genres
        }
      }
    }
  }
}`;

const getDetails = mkSwr<unknown>(15 * 60_000, 5 * 60_000, async (id: string) => {
  const d = await alQuery<{ Media: AlMedia }>(DETAILS_Q, { id: Number(id) });
  const m = d.Media;

  // ── Episode count verification for big anime ──────────────────────────────
  // AniList sometimes includes specials/movies/OVAs in the episode count
  // (e.g., Doraemon shows 927 but only ~600 actual episodes are available).
  // For FINISHED big anime (>100 episodes), cross-check with the episodes API
  // (api.bine.me) total_aired field and use the SMALLER count (actual available
  // episodes). For ONGOING anime, DON'T reduce the count — the episodes API may
  // just not have caught up yet.
  let verifiedEpisodeCount = m.episodes ?? null;
  if (verifiedEpisodeCount && verifiedEpisodeCount > 100 && m.status === "FINISHED") {
    try {
      const epsRes = await fetch(`${J4A_API}/${m.id}`, {
        headers: {
          "User-Agent": UA,
          "Accept": "application/json",
        },
        // HARD TIMEOUT — a stalling api.bine.me must not hang /details for
        // big FINISHED anime; on abort we keep AniList's own count.
        signal: AbortSignal.timeout(6_000),
      });
      if (epsRes.ok) {
        const epsJson = await epsRes.json() as { episodes?: { total_aired?: number } };
        if (epsJson.episodes?.total_aired) {
          const apiCount = epsJson.episodes.total_aired;
          // Use the smaller count — episodes API has the actual available eps
          if (apiCount < verifiedEpisodeCount) {
            verifiedEpisodeCount = apiCount;
          }
        }
      }
    } catch {
      // Episodes API check failed — keep AniList's count (no harm)
    }
  }

  // ── Next airing episode for countdown timer ───────────────────────────────
  // AniList returns `timeUntilAiring` in seconds from NOW. Convert to an
  // absolute timestamp so cached responses still have a correct countdown
  // when served later.
  const nextAiringEpisode = (m as AlMedia & {
    nextAiringEpisode?: { episode: number; timeUntilAiring: number } | null;
  }).nextAiringEpisode;
  const nextAiring = nextAiringEpisode
    ? {
        episode: nextAiringEpisode.episode,
        airsAt:  Date.now() + nextAiringEpisode.timeUntilAiring * 1000,
      }
    : null;

  const result = {
    id:           m.id,
    malId:        m.idMal ?? null,
    title:        title(m),
    romaji:       m.title?.romaji ?? null,
    titleNative:  m.title?.native ?? null,
    description:  stripHtml(m.description),
    posterUrl:    cover(m),
    bannerUrl:    m.bannerImage ?? null,
    color:        m.coverImage?.color ?? null,
    genres:       m.genres ?? [],
    type:         m.format ?? null,
    year:         m.seasonYear ?? m.startDate?.year ?? null,
    status:       m.status ?? null,
    episodeCount: verifiedEpisodeCount,
    duration:     (m as AlMedia & { duration?: number | null }).duration ?? null,
    rating:       m.averageScore ? +(m.averageScore / 10).toFixed(1) : null,
    averageScore: m.averageScore ?? null,
    popularity:   (m as AlMedia & { popularity?: number | null }).popularity ?? null,
    favourites:   (m as AlMedia & { favourites?: number | null }).favourites ?? null,
    season:       (m as AlMedia & { season?: string | null }).season ?? null,
    country:      (m as AlMedia & { countryOfOrigin?: string | null }).countryOfOrigin ?? null,
    startDate:    (m as AlMedia & { startDate?: { year?: number; month?: number; day?: number } | null }).startDate ?? null,
    endDate:      (m as AlMedia & { endDate?: { year?: number; month?: number; day?: number } | null }).endDate ?? null,
    studio:       m.studios?.nodes?.[0]?.name ?? null,
    studios:      m.studios?.nodes?.map((n: { name: string }) => n.name) ?? [],
    tags:         ((m as AlMedia & { tags?: { name: string }[] | null }).tags ?? []).map(t => t.name),
    trailer:      (() => { const t = (m as AlMedia & { trailer?: { id?: string; site?: string } | null }).trailer; return t?.id && t.site === "youtube" ? t.id : null; })(),
    externalLinks: ((m as AlMedia & { externalLinks?: { site: string; url: string }[] | null }).externalLinks ?? []).map(l => ({ site: l.site, url: l.url })),
    characters:   (((m as AlMedia & { characters?: { edges: { role: string; node: { id: number; name: { full: string }; image: { large: string } }; voiceActors?: { id: number; name: { full: string }; image: { large: string } }[] }[] } | null }).characters?.edges ?? []).map(e => ({
      id:     e.node.id,
      name:   e.node.name.full,
      image:  e.node.image?.large ?? "",
      role:   e.role,
      va:     e.voiceActors?.[0] ? { id: e.voiceActors[0].id, name: e.voiceActors[0].name.full, image: e.voiceActors[0].image?.large ?? "" } : null,
    }))),
    relations:    (m.relations?.edges ?? [])
      .filter(e => e.node.type === "ANIME" || e.node.type === "MANGA")
      .map(e => ({
        id:          e.node.id,
        title:       title(e.node),
        posterUrl:   cover(e.node),
        color:       e.node.coverImage?.color ?? null,
        relation:    e.relationType,
        format:      e.node.format ?? null,
        status:      e.node.status ?? null,
        episodes:    e.node.episodes ?? null,
        year:        e.node.seasonYear ?? null,
        score:       e.node.averageScore ?? null,
        type:        e.node.type ?? null,
      })),
    recommendations: (((m as AlMedia & { recommendations?: { nodes: { mediaRecommendation: AlMedia }[] } | null }).recommendations?.nodes ?? [])
      .map(n => n.mediaRecommendation)
      .filter(r => r && r.type === "ANIME")
      .map(r => ({
        id:        r.id,
        title:     title(r),
        posterUrl: cover(r),
        color:     r.coverImage?.color ?? null,
        format:    r.format ?? null,
        status:    r.status ?? null,
        episodes:  r.episodes ?? null,
        year:      r.seasonYear ?? null,
        score:     r.averageScore ?? null,
        genres:    r.genres ?? [],
      }))),
    nextAiring,
  };

  // ── AIRING FRESHNESS ───────────────────────────────────────────────────────
  // RELEASING / NOT_YET_RELEASED entries change (episode counts tick up,
  // countdowns advance, then the entry flips to FINISHED) — cache them for
  // only 2 minutes so "new episode just dropped" shows up fast. FINISHED /
  // CANCELLED entries are immutable → keep the 15-minute default. This is
  // the fix for the old-site bug where new anime/episodes never appeared.
  const airing = m.status === "RELEASING" || m.status === "NOT_YET_RELEASED";
  return airing
    ? swrFresh(result, 2 * 60_000, 60_000)
    : result;
});

// Per-id stores: persisted + seeded on boot (serve-stale through outages)
// but NOT background-synced — unbounded key spaces would hammer AniList.
registerSwr("details", getDetails, { maxPersist: 300 });

router.get("/anime/:id/details", async (req: Request, res: Response) => {
  const anilistId = Number(req.params.id);
  if (!Number.isFinite(anilistId) || anilistId <= 0) {
    return res.status(400).json({ error: "Invalid anime id" });
  }
  try {
    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // Translate anilist_id → mal_id (ARM-first, AniList-free), then fetch from
    // MAL. Returns the same response shape as the AniList route.
    //
    // FALLBACK: when MAL returns no episodeCount (often 0 for ongoing series
    // like One Piece — MAL says 0, AniList says 1174), we fetch AniList's
    // episode count separately and merge it in. This is a hybrid approach:
    // MAL data for posters/synopses/scores, AniList for episode counts.
    if (useMalForCatalog()) {
      try {
        const malNode = await fetchMalDetailsByAnilistId(anilistId, MalClient.malDetails);
        if (malNode) {
          const details = await malNodeToDetails(malNode, anilistId);

          // If MAL returned no episode count (ongoing series), patch in
          // AniList's count + nextAiringEpisode (MAL has neither).
          if (details.episodeCount == null) {
            try {
              const md = await alQuery<{
                Media: {
                  episodes: number | null;
                  nextAiringEpisode: { episode: number; timeUntilAiring: number } | null;
                };
              }>(
                `query($id: Int) {
                  Media(id: $id, type: ANIME) {
                    episodes
                    nextAiringEpisode { episode timeUntilAiring }
                  }
                }`,
                { id: anilistId },
              );
              if (md.Media.episodes) details.episodeCount = md.Media.episodes;
              if (md.Media.nextAiringEpisode) {
                details.nextAiring = {
                  episode: md.Media.nextAiringEpisode.episode,
                  airsAt:  Date.now() + md.Media.nextAiringEpisode.timeUntilAiring * 1000,
                };
              }
            } catch (e) {
              console.warn("[details] AniList episode-count patch failed", e);
            }
          }

          return res.json(details);
        }
        // No MAL ID for this anime — fall through to AniList
        console.warn(`[details] anilist ${anilistId} has no MAL ID — falling back to AniList`);
      } catch (e) {
        console.error("[details] MAL failed, falling back to AniList", e);
        // fall through to AniList
      }
    }

    // ── ANILIST DATA SOURCE (default) — RESILIENT ──────────────────────────────
    // DETAILS RESILIENCE (2026-11-02, "details never load / no results" fix):
    // AniList is degraded to 30 req/min (x-ratelimit-limit: 30, measured) and
    // 429s in bursts — a cold details entry used to await alQuery's full
    // retry ladder (9 s timeouts × retries + 12–20 s Retry-After waits) and
    // then 502 with nothing cached. Three layers now:
    //   1. 5 s race — a cached entry (even long-stale; disk-seeded on boot)
    //      serves IMMEDIATELY while revalidation continues in the background.
    //   2. Fallback chain — MAL (official, if MAL_CLIENT_ID) → Jikan (no key)
    //      → Kitsu (no key), IDs translated AniList-free via ARM: details
    //      answer even when AniList is COMPLETELY down.
    //   3. Fallback results are seeded into getDetails → the next hit is
    //      instant, the disk mirror persists them, and AniList auto-upgrades
    //      the entry back to full richness once it recovers (self-healing).
    const serveData = (data: { status?: string | null }) => {
      // Edge/browser cache-control by freshness class — airing pages can't be
      // pinned for long (new episodes), finished anime cache for 30 min.
      const airing = data.status === "RELEASING" || data.status === "NOT_YET_RELEASED";
      setCacheCtl(
        res,
        airing ? CC.airingPage.maxAge    : CC.settled.maxAge,
        airing ? CC.airingPage.sMaxAge   : CC.settled.sMaxAge,
      );
      res.json(data);
    };

    // ── KOTOPLAY DATA SOURCE (this version's default) ──────────────────────────
    if (useKotoForCatalog()) {
      try {
        const resolved = await koto.resolveKotoByAnilistId(anilistId);
        if (resolved) {
          const record = resolved.anime;
          const [relatedCards, seasonCards] = await Promise.all([
            record.related?.length ? koto.kotoCards(record.related) : Promise.resolve([] as koto.KotoCard[]),
            record.seasons?.length ? koto.kotoCards(record.seasons) : Promise.resolve([] as koto.KotoCard[]),
          ]);
          const details = koto.kotoAnimeToDetails(record, relatedCards, seasonCards) as { status?: string | null };
          return serveData(details);
        }
        console.warn(`[details] anilist ${anilistId} not on KotoPlay — falling back to AniList`);
      } catch (e) {
        console.error("[details] KotoPlay failed, falling back to AniList", e);
      }
    }

    let d: unknown;
    try {
      d = await Promise.race([
        getDetails(req.params.id!),
        new Promise<{ __timeout: true }>((r) => setTimeout(() => r({ __timeout: true }), 5_000)),
      ]);
    } catch {
      // AniList threw outright (429 storm / outage) — stale, then the chain.
      const stale = getDetails.peek(req.params.id!);
      if (stale) return serveData(stale.data as { status?: string | null });
      const fb = await fallbackDetails(anilistId);
      if (fb) {
        getDetails.seed(req.params.id!, fb.data);
        return serveData(fb.data);
      }
      console.error("[details] AniList failed and no fallback source answered");
      return res.status(502).json({ error: "Not found" });
    }

    if ((d as { __timeout?: true }).__timeout) {
      // AniList is taking >5 s — never make the user wait longer than that.
      const stale = getDetails.peek(req.params.id!);
      if (stale) return serveData(stale.data as { status?: string | null });
      const fb = await fallbackDetails(anilistId);
      if (fb) {
        getDetails.seed(req.params.id!, fb.data);
        return serveData(fb.data);
      }
      return res.status(503).json({ error: "Details is busy — try again in a moment" });
    }

    serveData(d as { status?: string | null });
  } catch (e) {
    console.error("[details]", e);
    res.status(502).json({ error: "Not found" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/season-chain
//
// Walks the AniList PREQUEL/SEQUEL chain in BOTH directions to build the
// complete, ordered season list for an anime. Solves the "last season shows
// nothing" problem: each anime only knows its IMMEDIATE neighbours, so we
// hop backwards through prequels until we reach the first entry, then walk
// forwards through sequels to the end. The result contains EVERY season in
// the franchise line, with `isCurrent` marking the requested one.
// ─────────────────────────────────────────────────────────────────────────────

const CHAIN_Q = `query($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    format status episodes seasonYear
    startDate { year }
    coverImage { extraLarge large }
    title { english romaji }
    relations {
      edges {
        relationType(version: 2)
        node {
          id type format status episodes seasonYear
          startDate { year }
          coverImage { extraLarge large }
          title { english romaji }
        }
      }
    }
  }
}`;

interface ChainNode {
  id:         number;
  title:      string;
  posterUrl:  string;
  type:       string | null;
  episodes:   number | null;
  status:     string | null;
  year:       number | null;
}

const chainNode = (m: AlMedia): ChainNode => ({
  id:        m.id,
  title:     title(m),
  posterUrl: cover(m),
  type:      m.format ?? null,
  episodes:  m.episodes ?? null,
  status:    m.status ?? null,
  year:      m.seasonYear ?? m.startDate?.year ?? null,
});

async function fetchChainNode(id: number): Promise<{
  node: ChainNode;
  prequelId: number | null;
  sequelId: number | null;
} | null> {
  try {
    const d = await alQuery<{ Media: AlMedia }>(CHAIN_Q, { id });
    if (!d?.Media) return null;
    const edges = d.Media.relations?.edges ?? [];
    const pre = edges.find(e => e.relationType === "PREQUEL"  && e.node.type === "ANIME");
    const seq = edges.find(e => e.relationType === "SEQUEL"   && e.node.type === "ANIME");
    return {
      node:     chainNode(d.Media),
      prequelId: pre?.node.id ?? null,
      sequelId:  seq?.node.id ?? null,
    };
  } catch {
    return null;
  }
}

const getSeasonChain = mkSwr<unknown>(30 * 60_000, 15 * 60_000, async (id: string) => {
  const anilistId = Number(id);

  // Fetched-node cache shared by both walks so backward-discovered nodes are
  // REUSED in the forward walk instead of being treated as loops.
  const fetched = new Map<number, Awaited<ReturnType<typeof fetchChainNode>>>();
  const ensure = async (nodeId: number) => {
    if (fetched.has(nodeId)) return fetched.get(nodeId) ?? null;
    const n = await fetchChainNode(nodeId);
    if (n) fetched.set(nodeId, n);
    return n;
  };

  // Fetch the requested anime, then walk PREQUEL links backwards to the
  // beginning of the franchise.
  let origin = await ensure(anilistId);
  if (!origin) return { seasons: [] };

  let guard = 0;
  while (origin.prequelId && guard++ < 20) {
    const prev = await ensure(origin.prequelId);
    if (!prev) break;
    origin = prev;
    if (prev.node.id === anilistId) break; // loop safety
  }

  // Now walk SEQUEL links forwards from the earliest entry, collecting the
  // whole line in airing order. `seen` guards true cycles only.
  const ordered: ChainNode[] = [];
  const seen = new Set<number>();
  let cursor: Awaited<ReturnType<typeof fetchChainNode>> = origin;
  guard = 0;
  while (cursor && guard++ < 30) {
    if (seen.has(cursor.node.id)) break;
    seen.add(cursor.node.id);
    ordered.push(cursor.node);
    if (!cursor.sequelId) break;
    const next = await ensure(cursor.sequelId);
    if (!next) break;
    cursor = next;
  }

  return {
    seasons: ordered.map((s, idx) => ({
      ...s,
      isCurrent: s.id === anilistId,
      position:  idx + 1,
      total:     ordered.length,
    })),
  };
});

registerSwr("season-chain", getSeasonChain, { maxPersist: 200 });

router.get("/anime/:id/season-chain", async (req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    // kotoplay's own seasons[] list is already the full ordered franchise
    // line — no AniList chain-walking needed.
    if (useKotoForCatalog()) {
      try {
        const anilistId = Number(req.params.id);
        const resolved = await koto.resolveKotoByAnilistId(anilistId);
        if (resolved) {
          const cards = await koto.kotoCards(resolved.anime.seasons ?? []);
          const seasons = buildKotoSeasons(anilistId, cards);
          setCacheCtl(res, CC.settled.maxAge, CC.settled.sMaxAge);
          return res.json({
            seasons: seasons.map((s, idx) => ({
              ...s,
              isCurrent: s.id === anilistId,
              position:  idx + 1,
              total:     seasons.length,
            })),
          });
        }
        console.warn(`[season-chain] anilist ${anilistId} not on KotoPlay — falling back to AniList`);
      } catch (e) {
        console.error("[season-chain] KotoPlay failed, falling back to AniList", e);
      }
    }

    const out = await getSeasonChain(req.params.id);
    setCacheCtl(res, CC.settled.maxAge, CC.settled.sMaxAge);
    res.json(out);
  } catch (e) {
    console.error("[season-chain]", e);
    res.status(502).json({ error: "Failed to load season chain" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/seasons  (related series from AniList relations)
// ─────────────────────────────────────────────────────────────────────────────

router.get("/anime/:id/seasons", async (req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    if (useKotoForCatalog()) {
      try {
        const anilistId = Number(req.params.id);
        const resolved = await koto.resolveKotoByAnilistId(anilistId);
        if (resolved) {
          const cards = await koto.kotoCards(resolved.anime.seasons ?? []);
          return res.json({ seasons: buildKotoSeasons(anilistId, cards) });
        }
        console.warn(`[seasons] anilist ${anilistId} not on KotoPlay — falling back to AniList`);
      } catch (e) {
        console.error("[seasons] KotoPlay failed, falling back to AniList", e);
      }
    }

    const anilistId = Number(req.params.id);

    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // Fetch MAL details (which include related_anime) + map to seasons shape.
    if (useMalForCatalog()) {
      try {
        const malNode = await fetchMalDetailsByAnilistId(anilistId, MalClient.malDetails);
        if (malNode) {
          const related = MalClient.malRelatedAnime(malNode);
          const seasonsResp = await malRelatedToSeasons(related, anilistId);
          return res.json(seasonsResp);
        }
        // No MAL ID — fall through to AniList
      } catch (e) {
        console.error("[seasons] MAL failed, falling back to AniList", e);
        // fall through
      }
    }

    // ── ANILIST DATA SOURCE (default) ───────────────────────────────────────────
    const d      = await alQuery<{ Media: AlMedia }>(DETAILS_Q, { id: anilistId });
    const edges  = d.Media.relations?.edges ?? [];
    const seasons = edges
      .filter(
        (e) =>
          ["SEQUEL", "PREQUEL", "SIDE_STORY"].includes(e.relationType) &&
          e.node.type === "ANIME",
      )
      .map((e) => ({
        id:        e.node.id,
        title:     title(e.node),
        isCurrent: e.node.id === anilistId,
        posterUrl: cover(e.node),
        type:      e.node.format ?? null,
        episodes:  e.node.episodes ?? null,
        status:    e.node.status ?? null,
        year:      e.node.seasonYear ?? null,
      }));
    res.json({ seasons });
  } catch (e) {
    res.status(502).json({ error: "Failed to load seasons" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/episodes  (api.bine.me primary, AniList+Kitsu fallback)
// ────────────────────────────────────────────────────────────────────────────
//
// EPISODE DATA SOURCE — 2-tier fallback:
//
//   TIER 1 (PRIMARY): api.bine.me episodes API
//     GET {EPISODES_API_URL}/api/episodes/<anilistId>
//       (default EPISODES_API_URL = https://api.bine.me)
//     Returns:
//       artworks.clear_logo            — transparent PNG logo for the brand overlay
//       episodes.total_aired           — actual available episode count
//       episodes.first_aired / last_aired / next_scheduled — bookends + countdown
//       episodes.list[]                — per-episode metadata with multiple
//                                        image-quality variants:
//                                          still_url_w_jpg   (web JPEG, picked)
//                                          still_url_c_jpg   (compact JPEG)
//                                          still_url_m_jpg   (mobile JPEG)
//                                          still_url_w / _c / _m (webp variants)
//
//   TIER 2 (FALLBACK): AniList + Kitsu (original implementation below)
//     AniList for authoritative aired count + nextAiringEpisode.
//     Kitsu via ARM for episode titles + thumbnails.
//     Used when the episodes API is down, returns no episodes, or fails.
//     DO NOT MODIFY — keep the original logic intact as a safety net.
//
// Both paths return the SAME response shape so the frontend doesn't care
// which source produced the data.

interface BineEpisode {
  number:        number;
  title?:        string | null;
  air_date?:     string | null;
  aired?:        boolean;
  still_url_w_jpg?: string | null;
}
interface BineEpisodesResponse {
  anilist_id?: number;
  title?:      string;
  status?:     string;
  ongoing?:    boolean;
  artworks?:   { clear_logo?: string | null; poster?: string | null; banner?: string | null } | null;
  episodes?: {
    total_aired?:     number;
    total_scheduled?: number;
    specials_count?:  number;
    first_aired?:     BineEpisode | null;
    last_aired?:      BineEpisode | null;
    next_scheduled?:  BineEpisode | null;
    list?:            BineEpisode[];
  };
}

// Fetch episodes from api.bine.me — returns null on any failure
// (caller falls back to AniList+Kitsu). Cached via the same SWR wrapper as
// the existing implementation, so repeated calls are instant.
//
// Picks `still_url_w_jpg` for thumbnails — the wide JPEG variant is the best
// trade-off for web use (sharp thumbnails, small payload, no webp fallback needed).
async function fetchEpisodesFromJust4Anime(anilistId: number): Promise<{
  episodes:  unknown[];
  nextAiring: { episode: number; airsAt: number } | null;
} | null> {
  try {
    const res = await fetch(`${J4A_API}/${anilistId}`, {
      headers: {
        "User-Agent": UA,
        "Accept": "application/json",
      },
      // HARD TIMEOUT — same class of bug as the alQuery 9 s one: an api.bine.me
      // stall must never hang an /episodes (and thus a details page load) —
      // the AniList+Kitsu fallback path takes over instead.
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as BineEpisodesResponse;
    const eps = json.episodes?.list;
    if (!eps || !eps.length) return null;

    // api.bine.me returns next_scheduled only when an episode is upcoming.
    // Convert its ISO air_date to an absolute ms timestamp for the countdown.
    let nextAiring: { episode: number; airsAt: number } | null = null;
    const next = json.episodes?.next_scheduled;
    if (next?.number && next.air_date && !next.aired) {
      const airsAt = new Date(next.air_date).getTime();
      if (Number.isFinite(airsAt)) {
        nextAiring = { episode: next.number, airsAt };
      }
    }

    // Map to our existing episode shape so the frontend stays unchanged.
    // Key transformation notes:
    //   - `id` is the episode NUMBER (we use numeric IDs for routing).
    //   - `still_url_w_jpg` → `thumbnail` (wide JPEG variant — best for web)
    //   - `aired` flag from API (true/false); if missing, infer from air_date
    //   - `airsAt` only attached to the single next-scheduled episode
    //   - hasSub/hasDub default to true (the episodes API doesn't carry this)
    const episodes = eps.map((ep) => {
      const aired = ep.aired ?? (ep.air_date ? new Date(ep.air_date).getTime() <= Date.now() : true);
      const isNextAiring = nextAiring?.episode === ep.number && !aired;
      return {
        id:        ep.number,
        number:    ep.number,
        title:     ep.title || null,
        thumbnail: ep.still_url_w_jpg || null,
        filler:    false,
        airDate:   ep.air_date || null,
        aired,
        airsAt:    isNextAiring ? nextAiring!.airsAt : null,
        hasSub:    true,
        hasDub:    true,
      };
    });

    return { episodes, nextAiring };
  } catch {
    return null;
  }
}

const getEpisodes = mkSwr<unknown>(30 * 60_000, 10 * 60_000, async (id: string) => {
  const anilistId = Number(id);

  // ── TIER 1: just4anime.online (primary) ──────────────────────────────
  // Fired CONCURRENTLY with the AniList query below (2026-10-11 "details
  // page is a bit slow" fix): the two used to run SEQUENTIALLY, stacking
  // the full AniList round-trip (~0.4–0.9 s) on top of the api.bine.me
  // round-trip for every cold episode list. Started together, the cold
  // path is as fast as the slower of the two, not the sum of both.
  // (The SPECIAL short-circuit below may return before this settles — the
  // promise then lands harmlessly in the background; it never rejects.)
  const j4aPromise = fetchEpisodesFromJust4Anime(anilistId);

  // ── ALSO query AniList for nextAiringEpisode ─────────────────────────────
  // just4anime's database may be incomplete (e.g., Doraemon 2005 has 687 eps
  // on just4anime but AniList says next is ep 928). We need AniList's
  // nextAiringEpisode data to:
  //   1. Show the correct "ongoing" status
  //   2. Add placeholder episodes for the gap (just4anime count → AniList count)
  //   3. Attach the countdown timer to the correct next episode
  let anilistNextAiring: { episode: number; airsAt: number } | null = null;
  let anilistAiredCount = 0;
  // AIRING FLAG — set from AniList's status/nextAiringEpisode. Episode lists
  // for airing anime are the single most freshness-sensitive surface we
  // serve ("new episode just dropped, where is it?"): they get a 60-second
  // TTL instead of the 30-minute default. FINISHED anime never change.
  let airing = false;
  try {
    const md = await alQuery<{
      Media: {
        episodes:          number | null;
        format:            string | null;
        status:            string | null;
        nextAiringEpisode: { episode: number; timeUntilAiring: number } | null;
      }
    }>(
      `query($id: Int) {
        Media(id: $id, type: ANIME) {
          episodes format status
          nextAiringEpisode { episode timeUntilAiring }
        }
      }`,
      { id: anilistId },
    );
    const { episodes: totalEps, format, status, nextAiringEpisode } = md.Media;
    airing = status === "RELEASING" || status === "NOT_YET_RELEASED" || !!nextAiringEpisode;

    // ── SPECIAL FORMAT SHORT-CIRCUIT ───────────────────────────────────────
    // Per user spec: AniList correctly marks SPECIAL-format anime (single-ep
    // OADs, recap movies, etc.). For these, don't call api.bine.me — just
    // generate N episode entries (1, 2, 3...) using AniList's own episode
    // count. api.bine.me sometimes returns the parent series's episodes for
    // specials (e.g., for the AoT Final Chapters special, bine.me returned
    // 2 episodes of the parent AoT anime — confusing and wrong).
    //
    // Example: a special anime with AniList episodes=3 →
    //   ep 1, ep 2, ep 3 (all marked aired if status=FINISHED)
    //   no thumbnails (api.bine.me is bypassed), no per-ep titles
    if (format === "SPECIAL" && totalEps && totalEps > 0) {
      const airedFlag = status === "FINISHED" || status === "CANCELLED" || status === "RELEASING";
      const episodes = Array.from({ length: totalEps }, (_, i) => {
        const num = i + 1;
        return {
          id:        num,
          number:    num,
          title:     null,           // no per-ep title for specials
          thumbnail: null,           // no thumbnails (api.bine.me bypassed)
          filler:    false,
          airDate:   null,
          aired:     airedFlag,
          airsAt:    null,            // specials don't carry countdown timers
          hasSub:    true,
          hasDub:    true,
        };
      });
      const specialOut = { episodes, nextAiring: anilistNextAiring };
      return airing ? swrFresh(specialOut, 60_000, 30_000) : specialOut;
    }

    if (nextAiringEpisode) {
      anilistNextAiring = {
        episode: nextAiringEpisode.episode,
        airsAt:  Date.now() + nextAiringEpisode.timeUntilAiring * 1000,
      };
      anilistAiredCount = nextAiringEpisode.episode - 1;
    } else if (status === "FINISHED" || status === "CANCELLED") {
      anilistAiredCount = totalEps ?? 0;
    } else {
      anilistAiredCount = totalEps ?? 0;
    }
  } catch {
    // AniList query failed — continue with just4anime data alone
  }

  // AniList leg done — collect the (by now usually settled) api.bine.me leg.
  const j4aResult = await j4aPromise;

  if (j4aResult) {
    // ── MERGE just4anime episodes with AniList nextAiring ─────────────────
    // If AniList says there are more episodes than just4anime has
    // (e.g., just4anime has 687, AniList says next is 928), fill the gap
    // with placeholder episodes (no title/thumbnail but marked as aired).
    // Also use AniList's nextAiring data if just4anime doesn't have it.
    const j4aEps = j4aResult.episodes as any[];
    const j4aCount = j4aEps.length;
    const mergedNextAiring = j4aResult.nextAiring || anilistNextAiring;

    // If AniList knows about more episodes than just4anime has, add placeholders
    if (anilistAiredCount > j4aCount) {
      for (let num = j4aCount + 1; num <= anilistAiredCount; num++) {
        j4aEps.push({
          id:        num,
          number:    num,
          title:     null,
          thumbnail: null,
          filler:    false,
          airDate:   null,
          aired:     true,
          airsAt:    null,
          hasSub:    true,
          hasDub:    true,
        });
      }
    }

    // If AniList has a nextAiring episode that's beyond our current list,
    // add it as an upcoming episode with the countdown timer
    if (anilistNextAiring && anilistNextAiring.episode > j4aEps.length) {
      j4aEps.push({
        id:        anilistNextAiring.episode,
        number:    anilistNextAiring.episode,
        title:     null,
        thumbnail: null,
        filler:    false,
        airDate:   null,
        aired:     false,
        airsAt:    anilistNextAiring.airsAt,
        hasSub:    true,
        hasDub:    true,
      });
    }

    // Update any existing episode's airsAt with AniList's nextAiring if it matches
    if (anilistNextAiring) {
      const nextEp = j4aEps.find(e => e.number === anilistNextAiring!.episode);
      if (nextEp && !nextEp.aired) {
        nextEp.airsAt = anilistNextAiring.airsAt;
      }
    }

    const j4aOut = { episodes: j4aEps, nextAiring: mergedNextAiring };
    return airing ? swrFresh(j4aOut, 60_000, 30_000) : j4aOut;
  }

  // ── TIER 2: AniList + Kitsu (fallback — original implementation) ────────
  // (reached when just4anime failed entirely)
  // Use the AniList data we already fetched above
  const { idMal: malId } = await alQuery<{ Media: { idMal: number | null } }>(
    `query($id: Int) { Media(id: $id, type: ANIME) { idMal } }`,
    { id: anilistId },
  ).then(d => d.Media).catch(() => ({ idMal: null }));

  let kitsuMap = new Map<number, KitsuEp>();
  if (malId) {
    const kitsuId = await armKitsuId(malId);
    if (kitsuId != null) {
      kitsuMap = await fetchKitsuEps(kitsuId).catch(() => new Map());
    }
  }

  const totalToShow = anilistAiredCount + (anilistNextAiring ? 1 : 0);
  const count       = Math.max(totalToShow, 1);

  const episodes = Array.from({ length: count }, (_, i) => {
    const num    = i + 1;
    const kitsu  = kitsuMap.get(num);
    const isAired = num <= anilistAiredCount;
    return {
      id:        num,
      number:    num,
      title:     kitsu?.title   ?? null,
      thumbnail: kitsu?.thumbnail ?? null,
      filler:    false,
      airDate:   kitsu?.airdate  ?? null,
      aired:     isAired,
      airsAt:    (!isAired && anilistNextAiring?.episode === num) ? anilistNextAiring.airsAt : null,
      hasSub:    true,
      hasDub:    true,
    };
  });

  const tier2Out = { episodes, nextAiring: anilistNextAiring };
  return airing ? swrFresh(tier2Out, 60_000, 30_000) : tier2Out;
});

registerSwr("episodes", getEpisodes, { maxPersist: 300 });

// ── POPULAR PRE-WARM (2026-10-21, the "details page is a tortoise" fix) ────
// After every catalog-mirror sync pass, warm the TOP trending anime's
// details+episodes entries so a user's first tap on any trending card hits
// warm memory instead of a live AniList + j4a round-trip.
// 2026-11-02 trim: AniList's limit dropped to 30 req/min (x-ratelimit-limit,
// measured). The pass is now bounded to the top 12 with 300 ms spacing so
// its bucket drain stays a trickle (~2-3 AniList queries/min average) and
// can never crowd out user searches. POPULAR_WARM_OFF=1 disables entirely.
const POPULAR_WARM_N = 12;
setPopularWarmer(async () => {
  // Koto mode: details/episodes come from kotoplay's own cached data —
  // the AniList warm pass would only burn AniList rate budget.
  if (process.env.POPULAR_WARM_OFF === "1" || useKotoForCatalog()) return;
  const t = getTrending.peek("t");
  const items = ((t?.data as { items?: { id?: number }[] })?.items) ?? [];
  const ids = items
    .slice(0, POPULAR_WARM_N)
    .map((x) => Number(x.id))
    .filter((n) => Number.isFinite(n) && n > 0);
  for (const id of ids) {
    try {
      await getDetails(String(id));  // warm/refresh (mkSwr serves stale instantly)
      await getEpisodes(String(id));
      await new Promise((r) => setTimeout(r, 300)); // spacing: trickle, never a burst
    } catch {
      // one bad apple never stops the pass
    }
  }
});

router.get("/anime/:id/episodes", async (req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    // Episode list straight from kotoplay's own chapters[] — real episode
    // NAMES from KotoPlay, per-episode sub/dub availability, no probing.
    if (useKotoForCatalog()) {
      try {
        const anilistId = Number(req.params.id);
        const resolved = await koto.resolveKotoByAnilistId(anilistId);
        if (resolved) {
          const episodes = koto.kotoChaptersToEpisodes(resolved.anime);
          const nextAiring = kotoNextAiring(resolved.anime);
          const airing = !!nextAiring && nextAiring.airsAt > Date.now();
          setCacheCtl(
            res,
            airing ? CC.airingList.maxAge  : CC.settled.maxAge,
            airing ? CC.airingList.sMaxAge : CC.settled.sMaxAge,
          );
          return res.json({ episodes, nextAiring, source: "koto" });
        }
        console.warn(`[episodes] anilist ${anilistId} not on KotoPlay — falling back to AniList`);
      } catch (e) {
        console.error("[episodes] KotoPlay failed, falling back to AniList", e);
      }
    }

    const d = (await getEpisodes(req.params.id!)) as {
      nextAiring?: { episode: number; airsAt: number } | null;
    };
    // Airing anime (a future nextAiring exists) → 60 s edge TTL so a just-
    // dropped episode appears within a minute; finished anime → 1 h.
    const airing = !!d.nextAiring && d.nextAiring.airsAt > Date.now();
    setCacheCtl(
      res,
      airing ? CC.airingList.maxAge  : CC.settled.maxAge,
      airing ? CC.airingList.sMaxAge : CC.settled.sMaxAge,
    );
    res.json(d);
  } catch (e) {
    console.error("[episodes]", e);
    res.status(502).json({ error: "Failed to load episodes" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/skip-times/:epNum
// ─────────────────────────────────────────────────────────────────────────────

router.get("/anime/:id/skip-times/:epNum", async (req: Request, res: Response) => {
  try {
    const anilistId = Number(req.params.id);
    const epNum     = Number(req.params.epNum);
    const dur       = req.query.duration ? Math.round(Number(req.query.duration)) : 0;

    // malId: KotoPlay's own mapping first (this version's data source —
    // no AniList query), AniList as fallback.
    let malId: number | null = null;
    if (useKotoForCatalog()) {
      try {
        const card = await koto.resolveKotoCardByAnilistId(anilistId);
        malId = card?.mal_id ? Number(card.mal_id) : null;
      } catch {
        malId = null;
      }
    }
    if (!malId) {
      const md = await alQuery<{ Media: { idMal: number | null } }>(
        `query($id: Int) { Media(id: $id, type: ANIME) { idMal } }`,
        { id: anilistId },
      );
      malId = md.Media.idMal;
    }
    if (!malId) return void res.json({ op: null, ed: null });

    const skipUrl  = `${ANISKIP}/skip-times/${malId}/${epNum}?types=op,ed&episodeLength=${dur}`;
    const skipResp = await fetch(skipUrl);
    if (!skipResp.ok) return void res.json({ op: null, ed: null });

    const sd = (await skipResp.json()) as {
      results?: { skipType: string; interval: { startTime: number; endTime: number } }[];
    };
    const op = sd.results?.find((x) => x.skipType === "op");
    const ed = sd.results?.find((x) => x.skipType === "ed");

    res.json({
      op: op ? { start: op.interval.startTime, end: op.interval.endTime } : null,
      ed: ed ? { start: ed.interval.startTime, end: ed.interval.endTime } : null,
    });
  } catch {
    res.json({ op: null, ed: null });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /anime/:id/stream/:epNum?lang=sub|dub|hsub&provider=core|hd|vidstream
// (Anivexa — explicit single provider, no racing). The UI's provider tabs
// call this with exactly the provider the user picked (or the default,
// "core", on first load) — a stalled provider only ever affects its own
// tab, never the whole page.
// ─────────────────────────────────────────────────────────────────────────────

const VALID_PROVIDERS = ["core", "hd", "vidstream"] as const;
type ProviderName = typeof VALID_PROVIDERS[number];

// Lazy-import the JS stream handler once; re-used for every request.
let _streamWithFallback:
  | ((anilistId: string, providerName: string, lang: string, epNum: number) => Promise<unknown | null>)
  | null = null;
let _getAudioOptions:
  | ((providerName: string, anilistId: string, epNum: number) => Promise<{ code: string; label: string }[]>)
  | null = null;
let _findProviderForAudio:
  | ((anilistId: string, epNum: number, code: string, preferredProvider: string) => Promise<string | null>)
  | null = null;

async function getStreamHandlerMod() {
  if (!_streamWithFallback) {
    // Dynamic import avoids bundling issues with the raw JS provider files.
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore — plain-JS module, no type declarations needed
    const mod = await import("../anivexa/stream-handler.js");
    const typed = mod as unknown as {
      streamWithFallback: typeof _streamWithFallback;
      getAudioOptions: typeof _getAudioOptions;
      findProviderForAudio: typeof _findProviderForAudio;
    };
    _streamWithFallback = typed.streamWithFallback;
    _getAudioOptions = typed.getAudioOptions;
    _findProviderForAudio = typed.findProviderForAudio;
  }
  return { streamWithFallback: _streamWithFallback!, getAudioOptions: _getAudioOptions!, findProviderForAudio: _findProviderForAudio! };
}

// Cache stream results for 3 h (they're CDN-signed but long-lived)
const streamSwr = mkSwr<unknown>(3 * 60 * 60_000, 60 * 60_000, async (key: string) => {
  const [anilistId, provider, lang, epNumStr] = key.split(":");
  const { streamWithFallback } = await getStreamHandlerMod();
  const result = await streamWithFallback(anilistId!, provider!, lang!, Number(epNumStr));
  if (!result) throw new Error(`Provider "${provider}" could not serve this episode`);
  return result;
});

router.get("/anime/:id/stream/:epNum", async (req: Request, res: Response) => {
  const anilistId = req.params.id!;
  const epNum     = Number(req.params.epNum);
  // `lang` used to be locked to "sub"|"dub" — now it's whatever real audio
  // code the picker offered (still "sub"/"dub" for the binary providers,
  // but can be "hsub" for AniNico).
  const lang      = (req.query.lang as string) || "sub";
  const provider  = (req.query.provider as string) || "core";

  if (isNaN(epNum)) return void res.status(400).json({ error: "Invalid episode number" });
  if (!VALID_PROVIDERS.includes(provider as ProviderName)) {
    return void res.status(400).json({ error: `Unknown provider "${provider}"` });
  }

  try {
    const result = await streamSwr(`${anilistId}:${provider}:${lang}:${epNum}`);
    res.json(result);
  } catch (e) {
    console.error("[stream]", e);
    res.status(502).json({ error: `Stream unavailable from ${provider} for this episode` });
  }
});

// Real per-episode audio-track list for one provider — backs the Audio
// picker so it only ever shows tracks that actually exist for this
// provider+episode instead of a hardcoded Sub/Dub pair.
const audioOptionsSwr = mkSwr<{ code: string; label: string }[]>(3 * 60 * 60_000, 60 * 60_000, async (key: string) => {
  const [anilistId, provider, epNumStr] = key.split(":");
  const { getAudioOptions } = await getStreamHandlerMod();
  return getAudioOptions(provider!, anilistId!, Number(epNumStr));
});

router.get("/anime/:id/audio-options/:epNum", async (req: Request, res: Response) => {
  const anilistId = req.params.id!;
  const epNum     = Number(req.params.epNum);
  const provider  = (req.query.provider as string) || "core";

  if (isNaN(epNum)) return void res.status(400).json({ error: "Invalid episode number" });
  if (!VALID_PROVIDERS.includes(provider as ProviderName)) {
    return void res.status(400).json({ error: `Unknown provider "${provider}"` });
  }

  try {
    const options = await audioOptionsSwr(`${anilistId}:${provider}:${epNum}`);
    res.json({ provider, options });
  } catch (e) {
    console.error("[audio-options]", e);
    res.json({ provider, options: [] });
  }
});

// Given a language the CURRENT provider doesn't have, find the first other
// provider that genuinely does — backs the "auto-switch server when the
// picked language isn't available here" behavior.
router.get("/anime/:id/audio-options/:epNum/find-provider", async (req: Request, res: Response) => {
  const anilistId = req.params.id!;
  const epNum     = Number(req.params.epNum);
  const code      = (req.query.code as string) || "sub";
  const current   = (req.query.provider as string) || "core";

  if (isNaN(epNum)) return void res.status(400).json({ error: "Invalid episode number" });

  try {
    const { findProviderForAudio } = await getStreamHandlerMod();
    const provider = await findProviderForAudio(anilistId, epNum, code, current);
    res.json({ provider });
  } catch (e) {
    console.error("[find-provider]", e);
    res.json({ provider: null });
  }
});

// ── ReAnime raw + probe (client-header protected; see routes/index.ts) ──────
//
// reanime.to sits behind Cloudflare bot detection whose behavior depends on
// the caller's TLS fingerprint AND egress IP — it works from some hosts
// (dev machines, Alibaba HK) and fails from others (observed: Render/AWS),
// even with curl installed in the Docker image.
//
//   /anime/reanime-raw/:anilistId/:epNum
//     Returns the upstream flix JSON — but ONLY the links this host could
//     resolve. Deployments that CAN reach reanime.to can act as a relay for
//     ones that can't: set REANIME_RELAY_ORIGIN on the blocked host to the
//     origin of an unblocked deployment of this same app, and the reanime
//     provider will fall back to this endpoint there (see providers/reanime.js
//     strategy 4).
//
//   /anime/reanime-probe
//     Runs the full fetch strategy chain (curl → wget → node-fetch → relay)
//     live and reports which transport works from THIS host, with status,
//     latency and failure reason per strategy. Remote diagnosis without
//     shell access to the container.
router.get("/anime/reanime-raw/:anilistId/:epNum", async (req: Request, res: Response) => {
  // Relay-hop loop guard: when the request itself comes from another
  // deployment's reanime provider (x-anistream-relay-hop), answer with
  // DIRECT strategies only (curl/wget/node-fetch) — this host never relays
  // a relay, so chains (A→B→C…) are impossible while relaying still works.
  const isRelayHop = !!req.get("x-anistream-relay-hop");
  const anilistId = req.params.anilistId!;
  const epNum     = Number(req.params.epNum);
  if (!/^\d+$/.test(anilistId) || isNaN(epNum)) {
    return void res.status(400).json({ error: "Invalid id/episode" });
  }
  try {
    const { probeStrategies } = await import("../anivexa/providers/reanime.js");
    const { links } = await probeStrategies(anilistId, String(epNum), { noRelay: isRelayHop });
    if (!links) return void res.status(502).json({ error: "reanime.to unreachable from this host" });
    return void res.json({ success: true, links });
  } catch (e) {
    console.error("[reanime-raw]", e);
    return void res.status(502).json({ error: "relay lookup failed" });
  }
});

router.get("/anime/reanime-probe", async (req: Request, res: Response) => {
  const anilistId = (req.query.id as string) || "21";
  const epNum     = (req.query.ep as string) || "1";
  try {
    const { probeStrategies } = await import("../anivexa/providers/reanime.js");
    const result = await probeStrategies(anilistId, epNum);
    return void res.json({
      host: process.env.RENDER_EXTERNAL_HOSTNAME || null,
      // "env" = REANIME_RELAY_ORIGIN set explicitly; "default" = baked
      // Alibaba-HK relay (obfuscated in providers/reanime.js — host NOT
      // exposed here, this endpoint is callable by anyone who read the
      // frontend bundle); null = no relay at all (direct strategies only).
      relayConfigured: process.env.REANIME_RELAY_ORIGIN
        ? "env"
        : "default",
      ...result,
    });
  } catch (e) {
    console.error("[reanime-probe]", e);
    return void res.status(502).json({ error: String(e) });
  }
});

// ── Embed proxy ─────────────────────────────────────────────────────────────
// Hides upstream embed URLs (Koyeb, FlixCloud, etc.) from the browser.
//
// The stream handler stores each URL server-side under a short-lived opaque
// token (see anivexa/core/embed-token-store.js).  The browser only ever
// receives the token — the actual Koyeb/FlixCloud domain is NEVER sent to
// the client in any form (not even base64-encoded), so it cannot be
// recovered from the network tab, response bodies, or error pages.
//
// Two-step flow:
//   1. GET /embed-proxy?t=<token>
//        Server-side preflight: we fetch the upstream URL ourselves with a
//        3.5 s timeout. If the preflight FAILS (network error, ECONNRESET,
//        DNS failure, 5xx), we serve a branded "Stream Unavailable" HTML
//        page with NO iframe, NO upstream URL anywhere in the markup. The
//        user never sees the Koyeb/FlixCloud domain.
//        If the preflight PASSES, we serve a tiny HTML shell with an iframe
//        whose `src` is empty. The actual upstream URL is fetched client-side
//        via /embed-resolve?t=<token> using fetch() + postMessage, so the URL
//        is set programmatically (not in the initial HTML — network tab
//        "Response" tab on the embed-proxy request shows only the shell).
//
//   2. GET /embed-resolve?t=<token>  →  { url: string } | 404
//        Returns the upstream URL as JSON. The embed-proxy HTML uses this to
//        set iframe.src via JS. We don't expose this endpoint publicly in
//        the client bundle — it's only called from inside the embed-proxy
//        shell. Even if a user manually hits it, the URL returned is still
//        token-gated (4 h TTL) and can't be enumerated.

router.get("/embed-proxy", async (req: Request, res: Response) => {
  const token = req.query.t as string | undefined;
  if (!token) return void res.status(400).send("Bad request");

  // @ts-ignore — plain JS module
  const { lookupToken } = await import("../anivexa/core/embed-token-store.js");
  const target: string | null = lookupToken(token);
  if (!target) return void res.status(404).send("Not found or expired");

  // ── Server-side preflight ──────────────────────────────────────────────────
  // Fetch the upstream URL ourselves with a short timeout. If this fails,
  // the upstream server is down — we serve the branded error page WITHOUT
  // ever putting the URL in the response. The user sees "Stream Unavailable"
  // with a Switch Server button, and no upstream domain is leaked.
  let preflightOk = false;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const r = await fetch(target, {
      signal: controller.signal,
      headers: { "User-Agent": "AniStream-Preflight/1.0" },
      redirect: "follow",
    });
    clearTimeout(timeout);
    // 2xx/3xx/4xx all mean the server is alive — only 5xx and network errors
    // count as "down" for our purposes.
    preflightOk = r.status < 500;
  } catch {
    preflightOk = false;
  }

  if (!preflightOk) {
    // Branded error page — no iframe, no URL leak, no upstream domain visible.
    const errHtml = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;overflow:hidden;background:#06060a;font-family:'DM Sans',system-ui,sans-serif;color:#fff}
.wrap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;text-align:center;padding:32px;background:radial-gradient(circle at 50% 30%,rgba(220,38,38,0.08),transparent 60%)}
.icon{width:72px;height:72px;border-radius:50%;background:rgba(220,38,38,0.12);border:1px solid rgba(220,38,38,0.28);display:flex;align-items:center;justify-content:center;animation:pulse 2.2s ease-in-out infinite}
.icon svg{width:36px;height:36px;color:rgba(229,43,80,0.85)}
.title{font-size:20px;font-weight:800;letter-spacing:-0.01em;color:#fff}
.sub{font-size:13px;color:rgba(255,255,255,0.4);max-width:340px;line-height:1.6}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(220,38,38,0.25)}50%{box-shadow:0 0 0 14px rgba(220,38,38,0)}}
</style>
</head><body>
<div class="wrap">
  <div class="icon">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
  </div>
  <div>
    <div class="title">Stream Unavailable</div>
    <div class="sub" style="margin-top:8px">This server is currently offline or refusing connections.<br>Please switch to a different server using the server selector below the player.</div>
  </div>
</div>
</body></html>`;
    return res
      .setHeader("Content-Type", "text/html; charset=utf-8")
      .setHeader("X-Frame-Options", "SAMEORIGIN")
      .setHeader("Cache-Control", "no-store")
      .status(502)
      .send(errHtml);
  }

  // ── Happy path: iframe shell with XOR-encrypted URL ────────────────────────
  // The upstream URL is embedded in the HTML but XOR-encrypted with the
  // token as key + base64-encoded. The client-side JS decodes it and sets
  // it as the iframe's src.
  //
  // This is the ORIGINAL approach (before the server-side proxy experiment).
  // The server-side proxy broke the iframe chain — megaplay.buzz detected
  // it wasn't loading from the Railway API's origin and showed extra ads.
  //
  // With this approach:
  //   1. iframe loads the Railway API page DIRECTLY (proper referer chain)
  //   2. Railway API's page has its own iframe to megaplay.buzz
  //   3. megaplay.buzz sees the Railway API as origin → no extra ads
  //   4. The upstream URL is XOR-encrypted in the HTML (not plain text)
  //   5. Security headers still apply (X-Powered-By hidden, etc.)

  // XOR + base64 obfuscation
  function obfuscateUrl(url: string, key: string): string {
    const urlBytes = Buffer.from(url, "utf-8");
    const keyBytes = Buffer.from(key, "utf-8");
    const out = Buffer.alloc(urlBytes.length);
    for (let i = 0; i < urlBytes.length; i++) {
      out[i] = urlBytes[i]! ^ keyBytes[i % keyBytes.length]!;
    }
    return out.toString("base64");
  }

  const obfuscatedUrl = obfuscateUrl(target, token);

  const shellHtml = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;overflow:hidden;background:#000;font-family:system-ui,sans-serif;color:#fff}
#fr{position:absolute;inset:0;width:100%;height:100%;border:none;opacity:0;transition:opacity .25s ease-out}
#ld{position:absolute;inset:0;background:#000;z-index:2;transition:opacity .3s}
#ld.hide{opacity:0;pointer-events:none}
</style>
</head><body>
<div id="ld"></div>
<iframe id="fr" allowfullscreen allow="autoplay;fullscreen;encrypted-media;picture-in-picture"></iframe>
<script>
(function(){
  var fr=document.getElementById('fr');
  var ld=document.getElementById('ld');
  var key="${token}";
  var enc="${obfuscatedUrl}";

  try {
    var raw=atob(enc);
    var urlBytes=new Uint8Array(raw.length);
    for(var i=0;i<raw.length;i++) urlBytes[i]=raw.charCodeAt(i);
    var keyBytes=new TextEncoder().encode(key);
    var out=new Uint8Array(urlBytes.length);
    for(var j=0;j<urlBytes.length;j++){
      out[j]=urlBytes[j]^keyBytes[j%keyBytes.length];
    }
    var decodedUrl=new TextDecoder().decode(out);

    fr.src=decodedUrl;
    fr.onload=function(){
      fr.style.opacity='1';
      ld.classList.add('hide');
      setTimeout(function(){ ld.style.display='none'; }, 320);
    };
  } catch(e){
    // Decode failed — leave black screen
  }
})();
</script>
</body></html>`;

  res
    .setHeader("Content-Type", "text/html; charset=utf-8")
    .setHeader("X-Frame-Options", "SAMEORIGIN")
    .setHeader("Cache-Control", "no-store")
    .send(shellHtml);
});

// ─────────────────────────────────────────────────────────────────────────────
// /embed-resolve — REMOVED for security
// ─────────────────────────────────────────────────────────────────────────────
// This endpoint used to return the upstream Koyeb/FlixCloud URL as plain JSON
// (`{ url: "https://...koyeb.app/..." }`). Anyone with DevTools open could see
// the full upstream domain in the Network tab response — defeating the entire
// purpose of the embed-proxy's URL-hiding design.
//
// The embed-proxy now embeds the URL DIRECTLY in its HTML shell, obfuscated
// via XOR cipher (token as key) + base64. The client-side JS decodes it.
// The URL never appears as plain text in ANY HTTP response body.
//
// This endpoint has been removed. If anyone queries it, they get a 404.
// (Keeping the route definition as a 404 stub so old embed-proxy HTML shells
// cached in browsers don't get a confusing Express default error page.)
router.get("/embed-resolve", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /upcoming — NOT_YET_RELEASED anime sorted by popularity
// ─────────────────────────────────────────────────────────────────────────────

const UPCOMING_Q = `query {
  Page(page: 1, perPage: 12) {
    media(type: ANIME, status: NOT_YET_RELEASED, sort: POPULARITY_DESC, isAdult: false) {
      id title { english romaji } coverImage { extraLarge large }
      format seasonYear episodes
    }
  }
}`;

const getUpcoming = mkSwr<unknown>(20 * 60_000, 10 * 60_000, async () => {
  const d = await alQuery<{ Page: { media: AlMedia[] } }>(UPCOMING_Q);
  return {
    items: d.Page.media.map((m) => ({
      id:           m.id,
      title:        title(m),
      posterUrl:    cover(m),
      type:         m.format ?? null,
      year:         m.seasonYear ?? null,
      episodeCount: m.episodes ?? null,
    })),
  };
});

registerSwr("upcoming", getUpcoming, { sync: true, defaultKeys: ["__upcoming__"], maxPersist: 2 });

router.get("/upcoming", async (_req: Request, res: Response) => {
  try {
    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    if (useKotoForCatalog()) {
      try {
        const home = await koto.kotoHome();
        const byId = kotoHomeMap(home);
        const items = kotoHomeListCards(byId, home.lists?.upcoming).map((c) => {
          const card = koto.kotoCardToAlCard(c);
          return { id: card.id, title: card.title, posterUrl: card.posterUrl, type: card.type, year: card.year, episodeCount: card.episodes };
        });
        if (items.length) {
          setCacheCtl(res, CC.slowCatalog.maxAge, CC.slowCatalog.sMaxAge);
          return res.json({ items, source: "koto" });
        }
      } catch (e) {
        console.error("[upcoming] KotoPlay failed, falling back to AniList", e);
      }
    }

    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // MAL has no dedicated "upcoming" filter. We use the NEXT season's anime —
    // since the current season is airing, next season's anime are "upcoming".
    // If next season has no data yet (very early), fall through to AniList.
    if (useMalForCatalog()) {
      try {
        const { season, year } = currentSeason();
        const next = currentSeasonAfter(season, year);
        // Sort by "members" (most popular first) so the most anticipated
        // upcoming shows appear at the top.
        const malNodes = await MalClient.malSeason(next.year, next.season.toLowerCase(), 12, "members");
        if (malNodes.length > 0) {
          const cards = await malNodesToCards(malNodes);
          return res.json({
            items: cards.map((c) => ({
              ...c,
              episodeCount: null, // MAL doesn't expose episode count in season endpoint
            })),
          });
        }
        // MAL next season empty — fall through to AniList
      } catch (e) {
        console.error("[upcoming] MAL failed, falling back to AniList", e);
        // fall through
      }
    }

    // ── ANILIST DATA SOURCE (default) ───────────────────────────────────────────
    setCacheCtl(res, CC.slowCatalog.maxAge, CC.slowCatalog.sMaxAge);
    res.json(await getUpcoming("__upcoming__"));
  } catch (e) {
    console.error("[upcoming]", e);
    res.status(502).json({ error: "Failed to load upcoming" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /browse — filterable anime catalog backed by AniList
// Query params: search, genre, year, season, format, status, sort, page
// ─────────────────────────────────────────────────────────────────────────────

const BROWSE_Q = `
query Browse(
  $page: Int, $perPage: Int,
  $search: String,
  $genre: String,
  $year: Int,
  $season: MediaSeason,
  $format: MediaFormat,
  $status: MediaStatus,
  $sort: [MediaSort]
) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage total }
    media(
      type: ANIME, isAdult: false,
      search: $search,
      genre: $genre,
      seasonYear: $year,
      season: $season,
      format: $format,
      status: $status,
      sort: $sort
    ) {
      id
      title { english romaji }
      coverImage { extraLarge large }
      format seasonYear episodes averageScore
    }
  }
}`;

const VALID_SORTS = new Set([
  "POPULARITY_DESC","SCORE_DESC","TRENDING_DESC",
  "UPDATED_AT_DESC","START_DATE_DESC","TITLE_ROMAJI",
]);
const VALID_FORMATS  = new Set(["TV","MOVIE","OVA","ONA","SPECIAL","MUSIC"]);
const VALID_STATUSES = new Set(["RELEASING","FINISHED","NOT_YET_RELEASED","CANCELLED","HIATUS"]);
const VALID_SEASONS  = new Set(["WINTER","SPRING","SUMMER","FALL"]);

router.get("/browse", async (req: Request, res: Response) => {
  try {
    const page    = Math.max(1, Math.min(50, Number(req.query.page) || 1));
    const search  = typeof req.query.search  === "string" && req.query.search.trim()  ? req.query.search.trim()  : undefined;
    const genre   = typeof req.query.genre   === "string" && req.query.genre.trim()   ? req.query.genre.trim()   : undefined;
    const rawYear = Number(req.query.year);
    const year    = rawYear >= 1960 && rawYear <= 2030 ? rawYear : undefined;
    const season  = typeof req.query.season === "string" && VALID_SEASONS.has(req.query.season.toUpperCase())
      ? req.query.season.toUpperCase() : undefined;
    const format  = typeof req.query.format === "string" && VALID_FORMATS.has(req.query.format.toUpperCase())
      ? req.query.format.toUpperCase() : undefined;
    const status  = typeof req.query.status === "string" && VALID_STATUSES.has(req.query.status.toUpperCase())
      ? req.query.status.toUpperCase() : undefined;
    const rawSort = typeof req.query.sort === "string" ? req.query.sort.toUpperCase() : "POPULARITY_DESC";
    const sort    = VALID_SORTS.has(rawSort) ? rawSort : "POPULARITY_DESC";

    // ── KOTOPLAY DATA SOURCE (this version's default) ─────────────────────
    // Frontend browse params map onto kotoplay's /data/browse filters.
    // AniList sort has no kotoplay equivalent — dropped (kotoplay's own
    // ordering applies). 'total' is optional in the UI shape.
    if (useKotoForCatalog()) {
      try {
        const KOTO_STATUS: Record<string, string> = {
          RELEASING: "Currently Airing",
          FINISHED: "Finished Airing",
          NOT_YET_RELEASED: "Not yet aired",
        };
        const d = await koto.kotoBrowse({
          keyword: search,
          genre,
          year,
          season: season?.toLowerCase(),
          type: format,
          status: status ? KOTO_STATUS[status] : undefined,
        }, page);
        const items = (d.anime ?? [])
          .filter((c) => Number(c.ani_id) > 0)
          .map((c) => {
            const card = koto.kotoCardToAlCard(c);
            return { id: card.id, title: card.title, posterUrl: card.posterUrl, type: card.type, year: card.year, rating: card.score };
          });
        setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
        return res.json({ items, hasNextPage: !!d.has_more, total: items.length, source: "koto" });
      } catch (e) {
        console.error("[browse] KotoPlay failed, falling back to AniList", e);
      }
    }

    // ── MAL DATA SOURCE ────────────────────────────────────────────────────────
    // MAL has a more limited browse API than AniList — no genre/year/season
    // filters on rankings. We use:
    //   - Search if `search` is provided
    //   - Otherwise rankings by sort type (POPULARITY_DESC → bypopularity,
    //     SCORE_DESC → all, TRENDING_DESC → airing)
    // Filters (genre/year/season/format/status) are silently dropped on MAL —
    // the user's selection still appears in the URL but doesn't restrict.
    // Pagination is also limited — MAL returns up to 100 items per ranking
    // call; we serve a single page of 18 from the result.
    if (useMalForCatalog()) {
      try {
        let malNodes: Awaited<ReturnType<typeof MalClient.malSearch>>;
        if (search) {
          malNodes = await MalClient.malSearch(search, 18 * page);
        } else {
          // Map AniList sort to MAL ranking_type
          const rankingType =
            sort === "SCORE_DESC"      ? "all" :
            sort === "TRENDING_DESC"    ? "airing" :
            sort === "POPULARITY_DESC"  ? "bypopularity" :
            /* default */                 "bypopularity";
          malNodes = await MalClient.malRanking(rankingType, 18 * page);
        }

        // Slice for the requested page
        const start = (page - 1) * 18;
        const pageNodes = malNodes.slice(start, start + 18);
        const cards = await malNodesToCards(pageNodes);

        return res.json({
          items: cards,
          hasNextPage: malNodes.length > start + 18,
          total: malNodes.length,
        });
      } catch (e) {
        console.error("[browse] MAL failed, falling back to AniList", e);
        // fall through to AniList
      }
    }

    // ── ANILIST DATA SOURCE (default) ───────────────────────────────────────────
    const variables: Record<string, unknown> = {
      page, perPage: 18,
      sort: [sort],
      ...(search !== undefined && { search }),
      ...(genre  !== undefined && { genre }),
      ...(year   !== undefined && { year }),
      ...(season !== undefined && { season }),
      ...(format !== undefined && { format }),
      ...(status !== undefined && { status }),
    };

    // Key = the exact AniList variable set. The SWR cache below (see
    // getBrowse at the bottom of this file) turns repeat views of the same
    // filter combo from a live 350-520 ms AniList round-trip into a ~1 ms
    // memory hit, revalidating in the background so new releases still
    // show up within ~2 minutes.
    const browseKey = JSON.stringify(variables);
    const d = await getBrowse(browseKey);

    setCacheCtl(res, CC.airingPage.maxAge, CC.airingPage.sMaxAge);
    res.json(d);
  } catch (e) {
    console.error("[browse]", e);
    res.status(502).json({ error: "Failed to browse anime" });
  }
});


// ─────────────────────────────────────────────────────────────────────────────
// BROWSE SWR CACHE (2026-10-13 "browse section is slow" fix)
// ─────────────────────────────────────────────────────────────────────────────
// /browse used to hit AniList LIVE on every single request — 350-520 ms per
// scroll/filter change even for the same popular filter combo (the only
// catalog route with no cache at all). Each normalized filter combination is
// now cached for 2 minutes (browse surfaces track new releases — same
// freshness class as home) with a 60 s SWR window, so repeat views of the
// same combo are served in ~1 ms from memory while a background revalidate
// keeps the grid fresh. Store capped at 256 entries (FIFO evict) so filter
// permutations can never grow it unbounded.

interface BrowseResult {
  items: {
    id:        number;
    title:     string;
    posterUrl: string;
    type:      string | null;
    year:      number | null;
    rating:    number | null;
  }[];
  hasNextPage: boolean;
  total:       number;
}

const getBrowse = mkSwr<BrowseResult>(
  2 * 60_000,
  60_000,
  async (key: string): Promise<BrowseResult> => {
    const variables = JSON.parse(key) as Record<string, unknown>;
    const d = await alQuery<{
      Page: {
        pageInfo: { hasNextPage: boolean; total: number };
        media: AlMedia[];
      };
    }>(BROWSE_Q, variables);

    return {
      items: d.Page.media.map(m => ({
        id:        m.id,
        title:     title(m),
        posterUrl: cover(m),
        type:      m.format ?? null,
        year:      m.seasonYear ?? null,
        rating:    m.averageScore ? m.averageScore / 10 : null,
      })),
      hasNextPage: d.Page.pageInfo.hasNextPage,
      total:       d.Page.pageInfo.total,
    };
  },
  256, // max entries — FIFO evict past this
);

export default router;
