// ─────────────────────────────────────────────────────────────────────────────
// fallback-sources — the AniList replacement layer (2026-11-02)
// ─────────────────────────────────────────────────────────────────────────────
//
// USER PROBLEM: AniList's GraphQL API degraded to 30 req/min (measured
// x-ratelimit-limit: 30, down from 90) and returns 429s in bursts. Details
// pages "never load", search shows "no results". Bypassing their rate limit
// is not possible — so this is the REPLACEMENT: a resilient multi-source
// data layer where AniList is just one leg of four.
//
// THE CHAIN (per surface):
//   primary  AniList GraphQL  — fast when it works; stays the default
//   fallback MAL official API — 10 req/s, 20× AniList's current limit
//                                (needs the free MAL_CLIENT_ID env; optional)
//   fallback Jikan (MAL data) — no key, ~60 req/min, community-run
//   fallback Kitsu            — no key, generous limits, its own database
//
// ID translation is AniList-FREE (ARM, relations.yuna.moe) so the chain can
// fire exactly when AniList is down. Every leg has: a hard timeout, a
// circuit breaker (3 consecutive failures → 10-minute cool-off), per-host
// request pacing, and a TTL cache. Leg payloads are normalized into
// MalAnimeNode and flow through the EXISTING MAL→AniList mapper — the
// frontend response shapes never change.
//
// Sources evaluated and REJECTED (2026-11-02, measured):
//   anify.tv      — 301 redirect loop even with cookies; dead
//   animeapi.in   — DNS gone
//   miruro.cx     — Cloudflare challenge (403) + queries AniList from the
//                   browser anyway, so it has no own AniList database
//   Kitsu mapping filter[externalSite]=anilist — mappings empty
//
// Env knobs (all optional):
//   MAL_CLIENT_ID        — enables the MAL official leg
//   FALLBACK_SOURCES_OFF — "1" disables the whole fallback layer
// ─────────────────────────────────────────────────────────────────────────────

import * as MalClient from "../anivexa/mal/client.js";
import type { MalAnimeNode } from "../anivexa/mal/client.js";
import {
  malNodeToDetails, malNodesToCards, malIdsToAnilistIds, anilistIdToMalId,
} from "../anivexa/mal/mapper.js";
import type { AnimeCard } from "../anivexa/mal/mapper.js";
import { armAnilistToKitsu, armKitsuToAnilist } from "./arm-ids.js";
import { logger } from "./logger.js";

const FALLBACK_OFF = process.env.FALLBACK_SOURCES_OFF === "1";

// Episode-count patch source (same one the AniList details fetcher uses for
// big finished anime): AniList-independent, so it works during outages.
const J4A_API = ((process.env.EPISODES_API_URL || "https://api.bine.me")
  .replace(/\/+$/, "")) + "/api/episodes";
const UA = "Mozilla/5.0 (compatible; AniStream/1.0)";

// ── circuit breaker ──────────────────────────────────────────────────────────
// 3 consecutive failures on a leg → skip that leg for 10 minutes. Keeps a
// dead/unreachable source (e.g. Jikan from some networks) from adding its
// full timeout to every request.

const LEG_OPEN_MS = 10 * 60_000;
const legFailStreak = new Map<string, number>();
const legOpenUntil  = new Map<string, number>();

function legAvailable(leg: string): boolean {
  return (legOpenUntil.get(leg) ?? 0) < Date.now();
}

function noteLegFail(leg: string): void {
  const streak = (legFailStreak.get(leg) ?? 0) + 1;
  legFailStreak.set(leg, streak);
  if (streak >= 3) {
    legOpenUntil.set(leg, Date.now() + LEG_OPEN_MS);
    legFailStreak.set(leg, 0);
    logger.warn({ leg, reopenInMs: LEG_OPEN_MS }, "Fallback leg circuit opened");
  }
}

function noteLegOk(leg: string): void {
  legFailStreak.set(leg, 0);
}

// ── per-host request pacing ──────────────────────────────────────────────────
// Serializes request STARTS per host with a minimum gap (Jikan allows ~3
// req/s and 60/min; Kitsu asks for caching; both are respected with margin).

const HOST_GAP_MS: Record<string, number> = {
  "api.jikan.moe": 400,
  "kitsu.app":     120,
};
const hostChains = new Map<string, Promise<void>>();

function hostGap(host: string): Promise<void> {
  const gap = HOST_GAP_MS[host] ?? 0;
  if (gap <= 0) return Promise.resolve();
  const prev = hostChains.get(host) ?? Promise.resolve();
  const next = prev.then(() => new Promise<void>((r) => setTimeout(r, gap)));
  hostChains.set(host, next);
  return next;
}

// ── tiny TTL cache (FIFO-capped) ─────────────────────────────────────────────

interface TtlEntry<T> { data: T; at: number }
function mkTtl<T>(ttlMs: number, cap = 2048) {
  const m = new Map<string, TtlEntry<T>>();
  return {
    get(key: string): TtlEntry<T> | undefined {
      const e = m.get(key);
      if (!e) return undefined;
      if (Date.now() - e.at > ttlMs) { m.delete(key); return undefined; }
      return e;
    },
    set(key: string, data: T): void {
      if (m.size >= cap) {
        const oldest = m.keys().next().value;
        if (oldest !== undefined) m.delete(oldest);
      }
      m.set(key, { data, at: Date.now() });
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// JIKAN — unofficial MyAnimeList REST API (api.jikan.moe). No key required.
// Responses carry the SAME data model as MAL's official API, so they are
// normalized into MalAnimeNode and run through the existing MAL mapper.
// ─────────────────────────────────────────────────────────────────────────────

const JIKAN = "https://api.jikan.moe/v4";

interface JikanEntry {
  mal_id?: number;
  type?: string;
  title?: string;
  url?: string;
  images?: { jpg?: { large_image_url?: string; image_url?: string } };
}

interface JikanAnime {
  mal_id?: number;
  title?: string;
  title_english?: string | null;
  title_japanese?: string | null;
  title_synonyms?: string[];
  images?: { jpg?: { large_image_url?: string; image_url?: string; medium_image_url?: string } };
  type?: string;
  episodes?: number | null;
  status?: string;
  aired?: { from?: string | null };
  season?: string | null;
  year?: number | null;
  score?: number | null;
  popularity?: number | null;
  synopsis?: string | null;
  background?: string | null;
  duration?: string | null;
  genres?: { mal_id?: number; name?: string }[];
  studios?: { mal_id?: number; name?: string }[];
  relations?: { relation?: string; entry?: JikanEntry[] }[];
  recommendations?: { entry?: JikanEntry }[];
}

/** "Finished Airing" → "finished_airing"; "TV Special" → "tv_special". */
function normEnum(s: string | null | undefined): string | undefined {
  const out = (s ?? "").toLowerCase().trim().replace(/\s+/g, "_");
  return out || undefined;
}

function parseDurationMinutes(s: string | null | undefined): number | null {
  if (!s) return null;
  const m = /(\d+)\s*min/i.exec(s);
  return m ? Number(m[1]) : null;
}

function jikanEntryToNode(e: JikanEntry): MalAnimeNode {
  const pic = e.images?.jpg?.large_image_url;
  return {
    id: e.mal_id ?? 0,
    title: e.title ?? "",
    main_picture: pic ? { large: pic, medium: e.images?.jpg?.image_url ?? pic } : null,
  };
}

function jikanToMalNode(j: JikanAnime): MalAnimeNode {
  const year =
    j.year ?? (j.aired?.from ? Number(j.aired.from.slice(0, 4)) : null);
  const minutes = parseDurationMinutes(j.duration);
  return {
    id: j.mal_id ?? 0,
    title: j.title ?? "",
    main_picture: j.images?.jpg?.large_image_url
      ? {
        large:  j.images.jpg.large_image_url,
        medium: j.images.jpg.image_url ?? j.images.jpg.large_image_url,
      }
      : null,
    alternative_titles: {
      en: j.title_english ?? undefined,
      ja: j.title_japanese ?? undefined,
      synonyms: j.title_synonyms ?? [],
    },
    mean: j.score ?? null,
    popularity: j.popularity ?? null,
    num_episodes: j.episodes ?? 0,
    status: normEnum(j.status),
    media_type: normEnum(j.type),
    start_season:
      year != null && Number.isFinite(year) ? { year, season: j.season ?? "" } : null,
    start_date: j.aired?.from ?? null,
    synopsis: j.synopsis ?? null,
    background: j.background ?? null,
    average_episode_duration: minutes != null ? minutes * 60 : null,
    genres:   (j.genres   ?? []).map((g) => ({ id: g.mal_id ?? 0, name: g.name ?? "" })),
    studios:  (j.studios  ?? []).map((s) => ({ id: s.mal_id ?? 0, name: s.name ?? "" })),
    related_anime: (j.relations ?? []).flatMap((r) =>
      (r.entry ?? [])
        .filter((e) => e.type === "anime" && e.mal_id)
        .map((e) => ({
          node: jikanEntryToNode(e),
          relation_type: normEnum(r.relation) ?? "",
          relation_type_formatted: r.relation ?? "",
        }))),
    recommendations: (j.recommendations ?? [])
      .filter((r) => r.entry?.mal_id)
      .map((r) => ({ node: jikanEntryToNode(r.entry!) })),
  };
}

async function jikanGet<T>(path: string): Promise<T> {
  await hostGap("api.jikan.moe");
  const r = await fetch(`${JIKAN}${path}`, {
    headers: { Accept: "application/json", "User-Agent": UA },
    signal:  AbortSignal.timeout(5_000),
  });
  if (!r.ok) throw new Error(`Jikan HTTP ${r.status}`);
  return (await r.json()) as T;
}

const jikanDetailCache = mkTtl<MalAnimeNode | null>(30 * 60_000);
const jikanSearchCache = mkTtl<MalAnimeNode[]>(5 * 60_000);
const jikanTopCache    = mkTtl<MalAnimeNode[]>(15 * 60_000);

export async function jikanDetail(malId: number): Promise<MalAnimeNode | null> {
  const key = String(malId);
  const hit = jikanDetailCache.get(key);
  if (hit) return hit.data;
  const d = await jikanGet<{ data: JikanAnime }>(`/anime/${malId}/full`);
  const node = d?.data ? jikanToMalNode(d.data) : null;
  jikanDetailCache.set(key, node);
  return node;
}

export async function jikanSearch(q: string, limit = 20): Promise<MalAnimeNode[]> {
  const key = `${q.toLowerCase()}:${limit}`;
  const hit = jikanSearchCache.get(key);
  if (hit) return hit.data;
  const d = await jikanGet<{ data: JikanAnime[] }>(
    `/anime?q=${encodeURIComponent(q)}&limit=${limit}&sfw=true`,
  );
  const nodes = (d?.data ?? []).map(jikanToMalNode);
  jikanSearchCache.set(key, nodes);
  return nodes;
}

export async function jikanTop(filter: string, limit = 20): Promise<MalAnimeNode[]> {
  const key = `${filter}:${limit}`;
  const hit = jikanTopCache.get(key);
  if (hit) return hit.data;
  const d = await jikanGet<{ data: JikanAnime[] }>(
    `/top/anime?filter=${encodeURIComponent(filter)}&limit=${limit}&sfw=true`,
  );
  const nodes = (d?.data ?? []).map(jikanToMalNode);
  jikanTopCache.set(key, nodes);
  return nodes;
}

// ─────────────────────────────────────────────────────────────────────────────
// KITSU — kitsu.app/api/edge. No key, no hard published limit, its own
// database (independent of both AniList AND MAL data pipelines).
// ─────────────────────────────────────────────────────────────────────────────

const KITSU = "https://kitsu.app/api/edge";

interface KitsuAttrs {
  canonicalTitle?: string;
  titles?: { en?: string | null; en_jp?: string | null; ja_jp?: string | null };
  synopsis?: string | null;
  posterImage?: { large?: string; medium?: string; original?: string } | null;
  coverImage?: { large?: string; original?: string } | null;
  episodeCount?: number | null;
  episodeLength?: number | null;
  averageRating?: string | null;
  subtype?: string | null;
  status?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

interface KitsuRec { id?: string; attributes?: KitsuAttrs }

interface KitsuIncluded {
  id?: string;
  type?: string;
  attributes?: { title?: string | null; canonicalTitle?: string | null } | null;
}

function kitsuStatus(s: string | null | undefined): string | undefined {
  switch ((s ?? "").toLowerCase()) {
    case "finished":  return "finished_airing";
    case "current":   return "currently_airing";
    case "upcoming":
    case "tba":
    case "unreleased": return "not_yet_aired";
    case "cancelled": return "cancelled";
    default: return undefined;
  }
}

function kitsuToMalNode(k: KitsuRec, categories: string[] = []): MalAnimeNode {
  const a = k.attributes ?? {};
  const year = a.startDate ? Number(a.startDate.slice(0, 4)) : null;
  const mean =
    a.averageRating != null && a.averageRating !== ""
      ? +(Number(a.averageRating) / 10).toFixed(2)
      : null;
  return {
    id: 0, // kitsu id is NOT a MAL id — malNodeToDetails maps id 0 → malId null
    title: a.titles?.en_jp ?? a.canonicalTitle ?? "",
    main_picture: {
      large:  a.posterImage?.original ?? a.posterImage?.large ?? "",
      medium: a.posterImage?.large ?? a.posterImage?.medium ?? "",
    },
    bannerUrl: a.coverImage?.large ?? a.coverImage?.original ?? null,
    alternative_titles: {
      en: a.titles?.en ?? a.canonicalTitle ?? undefined,
      ja: a.titles?.ja_jp ?? undefined,
      synonyms: [],
    },
    mean: mean != null && Number.isFinite(mean) ? mean : null,
    num_episodes: a.episodeCount ?? 0,
    status: kitsuStatus(a.status),
    media_type: (a.subtype ?? "").toLowerCase() || undefined,
    start_season:
      year != null && Number.isFinite(year) ? { year, season: "" } : null,
    start_date: a.startDate ?? null,
    end_date: a.endDate ?? null,
    synopsis: a.synopsis ?? null,
    average_episode_duration: a.episodeLength ? a.episodeLength * 60 : null,
    genres: categories,
    studios: [],
  };
}

async function kitsuGet<T>(path: string): Promise<T> {
  await hostGap("kitsu.app");
  const r = await fetch(`${KITSU}${path}`, {
    headers: { Accept: "application/vnd.api+json", "User-Agent": UA },
    signal:  AbortSignal.timeout(4_500),
  });
  if (!r.ok) throw new Error(`Kitsu HTTP ${r.status}`);
  return (await r.json()) as T;
}

const kitsuDetailCache = mkTtl<MalAnimeNode | null>(30 * 60_000);

export async function kitsuDetailByAnilistId(anilistId: number): Promise<MalAnimeNode | null> {
  const key = `al:${anilistId}`;
  const hit = kitsuDetailCache.get(key);
  if (hit) return hit.data;
  const kitsuId = await armAnilistToKitsu(anilistId);
  if (kitsuId == null) {
    kitsuDetailCache.set(key, null);
    return null;
  }
  // include=categories on the SAME request: genre names for the details
  // chips at zero extra latency (Kitsu compound documents).
  const d = await kitsuGet<{ data: KitsuRec; included?: KitsuIncluded[] }>(
    `/anime/${kitsuId}?include=categories`,
  );
  const cats = (d?.included ?? [])
    .filter((x) => x.type === "categories" && (x.attributes?.title ?? x.attributes?.canonicalTitle))
    .map((x) => ({ id: 0, name: x.attributes?.title ?? x.attributes?.canonicalTitle ?? "" }))
    .filter((c) => c.name)
    .slice(0, 12);
  const node = d?.data ? kitsuToMalNode(d.data, cats) : null;
  kitsuDetailCache.set(key, node);
  return node;
}

async function kitsuSearch(q: string, limit: number): Promise<KitsuRec[]> {
  const d = await kitsuGet<{ data: KitsuRec[] }>(
    `/anime?filter[text]=${encodeURIComponent(q)}&page[limit]=${limit}`,
  );
  return d?.data ?? [];
}

async function kitsuTrending(limit: number): Promise<KitsuRec[]> {
  const d = await kitsuGet<{ data: KitsuRec[] }>(`/trending/anime?page[limit]=${limit}`);
  return d?.data ?? [];
}

/** Kitsu search → frontend cards. Each kitsu result is translated to its
 *  AniList ID via ARM (reverse direction) so card URLs stay anilist. */
async function kitsuSearchCards(q: string, limit: number): Promise<AnimeCard[]> {
  const recs = await kitsuSearch(q, limit);
  const alIds = await Promise.all(recs.map((r) => armKitsuToAnilist(Number(r.id))));
  const cards: AnimeCard[] = [];
  recs.forEach((r, i) => {
    const alId = alIds[i];
    if (alId == null) return;
    const a = r.attributes ?? {};
    const year = a.startDate ? Number(a.startDate.slice(0, 4)) : null;
    cards.push({
      id:        alId,
      title:     a.titles?.en ?? a.canonicalTitle ?? "",
      posterUrl: a.posterImage?.original ?? a.posterImage?.large ?? "",
      type:      (a.subtype ?? "").toUpperCase() || null,
      year:      year != null && Number.isFinite(year) ? year : null,
    });
  });
  return cards;
}

// ─────────────────────────────────────────────────────────────────────────────
// DETAILS payload builder — MAL-shaped node → full AniList details shape
// ─────────────────────────────────────────────────────────────────────────────

interface YmdDate { year: number; month?: number; day?: number }

function parseYmd(s: string | null | undefined): YmdDate | null {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) {
    const y = Number(s.slice(0, 4));
    return Number.isFinite(y) && y > 1900 ? { year: y } : null;
  }
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

export interface FallbackRelation {
  id: number; title: string; posterUrl: string; color: string | null;
  relation: string; format: string | null; status: string | null;
  episodes: number | null; year: number | null; score: number | null;
  type: string;
}

export interface FallbackRec {
  id: number; title: string; posterUrl: string; color: string | null;
  format: string | null; status: string | null; episodes: number | null;
  year: number | null; score: number | null; genres: string[];
}

export interface FallbackDetailsData {
  id: number; malId: number | null;
  title: string; romaji: string | null; titleNative: string | null;
  description: string; posterUrl: string; bannerUrl: string | null;
  color: string | null; genres: string[]; type: string | null; year: number | null;
  status: string | null; episodeCount: number | null; duration: number | null;
  rating: number | null; averageScore: number | null;
  popularity: number | null; favourites: number | null;
  season: string | null; country: string | null;
  startDate: YmdDate | null; endDate: YmdDate | null;
  studio: string | null; studios: string[]; tags: string[]; trailer: string | null;
  externalLinks: { site: string; url: string }[];
  characters: unknown[];
  relations: FallbackRelation[];
  recommendations: FallbackRec[];
  nextAiring: { episode: number; airsAt: number } | null;
  source: string;
}

/** Build the full details payload from a MAL-shaped node. Relations and
 *  recommendations get their MAL ids translated to AniList ids via ARM;
 *  entries without a poster are skipped (no broken images). */
async function buildDetails(
  node: MalAnimeNode,
  anilistId: number,
  source: string,
): Promise<FallbackDetailsData> {
  const base = await malNodeToDetails(node, anilistId);

  const related = node.related_anime ?? [];
  const recs    = node.recommendations ?? [];
  const [relIds, recIds] = await Promise.all([
    malIdsToAnilistIds(related.map((r) => r.node.id)),
    malIdsToAnilistIds(recs.map((r) => r.node.id)),
  ]);

  const relations: FallbackRelation[] = related.flatMap((r, i) => {
    const alId = relIds[i];
    const poster = r.node.main_picture?.large ?? "";
    if (alId == null || !poster) return [];
    return [{
      id:        alId,
      title:     r.node.alternative_titles?.en || r.node.title,
      posterUrl: poster,
      color:     null,
      relation:  (r.relation_type ?? "").toUpperCase(),
      format:    r.node.media_type?.toUpperCase() ?? null,
      status:    r.node.status ?? null,
      episodes:  r.node.num_episodes ?? null,
      year:      r.node.start_season?.year ?? null,
      score:     r.node.mean ?? null,
      type:      "ANIME",
    }];
  });

  const recommendations: FallbackRec[] = recs.flatMap((r, i) => {
    const alId = recIds[i];
    const poster = r.node.main_picture?.large ?? "";
    if (alId == null || !poster) return [];
    return [{
      id:        alId,
      title:     r.node.alternative_titles?.en || r.node.title,
      posterUrl: poster,
      color:     null,
      format:    r.node.media_type?.toUpperCase() ?? null,
      status:    r.node.status ?? null,
      episodes:  r.node.num_episodes ?? null,
      year:      r.node.start_season?.year ?? null,
      score:     r.node.mean ?? null,
      genres:    (r.node.genres ?? []).map((g) => g.name),
    }];
  });

  const data: FallbackDetailsData = {
    ...base,
    color:        null,
    duration:     node.average_episode_duration
      ? Math.round(node.average_episode_duration / 60) : null,
    averageScore: node.mean != null ? Math.round(node.mean * 10) : null,
    popularity:   node.popularity ?? null,
    favourites:   null,
    season:       null,
    country:      null,
    startDate:    parseYmd(node.start_date),
    endDate:      parseYmd(node.end_date),
    studios:      (node.studios ?? []).map((s) => s.name),
    tags:         [],
    trailer:      null,
    externalLinks: [],
    characters:   [],
    relations,
    recommendations,
    source,
  };

  // ── Episode-count patch (AniList-independent) ───────────────────────────
  // MAL/Jikan say 0/null episodes for airing series (One Piece etc.); the
  // episodes API (api.bine.me) knows the real aired count and is completely
  // independent of AniList, so the fallback still shows a real episode count.
  if (!data.episodeCount) {
    try {
      const r = await fetch(`${J4A_API}/${anilistId}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal:  AbortSignal.timeout(4_000),
      });
      if (r.ok) {
        const j = (await r.json()) as { episodes?: { total_aired?: number } };
        if (j?.episodes?.total_aired && j.episodes.total_aired > 0) {
          data.episodeCount = j.episodes.total_aired;
        }
      }
    } catch {
      // best-effort only — a missing count renders as "?" on the frontend
    }
  }

  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// ORCHESTRATORS — what the routes call
// ─────────────────────────────────────────────────────────────────────────────

export interface FallbackDetails { data: FallbackDetailsData; source: "mal" | "jikan" | "kitsu" }

/** Details by AniList ID from the first healthy fallback leg.
 *  Returns null when every leg failed (route then 502s as before). */
export async function fallbackDetails(anilistId: number): Promise<FallbackDetails | null> {
  if (FALLBACK_OFF || !Number.isFinite(anilistId) || anilistId <= 0) return null;

  // Leg 1 — MAL official (only when MAL_CLIENT_ID is configured)
  if (MalClient.isMalEnabled() && legAvailable("mal")) {
    try {
      const malId = await anilistIdToMalId(anilistId);
      if (malId != null) {
        const node = await MalClient.malDetails(malId);
        if (node) {
          noteLegOk("mal");
          return { data: await buildDetails(node, anilistId, "mal"), source: "mal" };
        }
      }
    } catch {
      noteLegFail("mal");
    }
  }

  // Leg 2 — Jikan (no key)
  if (legAvailable("jikan")) {
    try {
      const malId = await anilistIdToMalId(anilistId); // ARM-cached — instant here
      if (malId != null) {
        const node = await jikanDetail(malId);
        if (node) {
          noteLegOk("jikan");
          return { data: await buildDetails(node, anilistId, "jikan"), source: "jikan" };
        }
      }
    } catch {
      noteLegFail("jikan");
    }
  }

  // Leg 3 — Kitsu (no key, own database)
  if (legAvailable("kitsu")) {
    try {
      const node = await kitsuDetailByAnilistId(anilistId);
      if (node) {
        noteLegOk("kitsu");
        return { data: await buildDetails(node, anilistId, "kitsu"), source: "kitsu" };
      }
    } catch {
      noteLegFail("kitsu");
    }
  }

  return null;
}

export interface FallbackCards { cards: AnimeCard[]; source: "mal" | "jikan" | "kitsu" }

/** Search cards from the first healthy fallback leg (AniList down/429). */
export async function fallbackSearchCards(q: string): Promise<FallbackCards | null> {
  if (FALLBACK_OFF || !q.trim()) return null;

  if (MalClient.isMalEnabled() && legAvailable("mal")) {
    try {
      const nodes = await MalClient.malSearch(q, 20);
      if (nodes.length > 0) {
        const cards = await malNodesToCards(nodes);
        if (cards.length > 0) {
          noteLegOk("mal");
          return { cards, source: "mal" };
        }
      }
    } catch {
      noteLegFail("mal");
    }
  }

  if (legAvailable("jikan")) {
    try {
      const nodes = await jikanSearch(q, 20);
      if (nodes.length > 0) {
        const cards = await malNodesToCards(nodes);
        if (cards.length > 0) {
          noteLegOk("jikan");
          return { cards, source: "jikan" };
        }
      }
    } catch {
      noteLegFail("jikan");
    }
  }

  if (legAvailable("kitsu")) {
    try {
      const cards = await kitsuSearchCards(q, 20);
      if (cards.length > 0) {
        noteLegOk("kitsu");
        return { cards, source: "kitsu" };
      }
    } catch {
      noteLegFail("kitsu");
    }
  }

  return null;
}

export interface FallbackTrending { items: AnimeCard[]; source: "mal" | "jikan" | "kitsu" }

/** Trending cards from the first healthy fallback leg. */
export async function fallbackTrending(): Promise<FallbackTrending | null> {
  if (FALLBACK_OFF) return null;

  if (MalClient.isMalEnabled() && legAvailable("mal")) {
    try {
      const nodes = await MalClient.malRanking("airing", 20);
      if (nodes.length > 0) {
        const cards = await malNodesToCards(nodes);
        if (cards.length > 0) {
          noteLegOk("mal");
          return { items: cards, source: "mal" };
        }
      }
    } catch {
      noteLegFail("mal");
    }
  }

  if (legAvailable("jikan")) {
    try {
      const nodes = await jikanTop("airing", 20);
      if (nodes.length > 0) {
        const cards = await malNodesToCards(nodes);
        if (cards.length > 0) {
          noteLegOk("jikan");
          return { items: cards, source: "jikan" };
        }
      }
    } catch {
      noteLegFail("jikan");
    }
  }

  if (legAvailable("kitsu")) {
    try {
      const recs = await kitsuTrending(20);
      const alIds = await Promise.all(recs.map((r) => armKitsuToAnilist(Number(r.id))));
      const items: AnimeCard[] = [];
      recs.forEach((r, i) => {
        const alId = alIds[i];
        if (alId == null) return;
        const a = r.attributes ?? {};
        const year = a.startDate ? Number(a.startDate.slice(0, 4)) : null;
        items.push({
          id:        alId,
          title:     a.titles?.en ?? a.canonicalTitle ?? "",
          posterUrl: a.posterImage?.original ?? a.posterImage?.large ?? "",
          type:      (a.subtype ?? "").toUpperCase() || null,
          year:      year != null && Number.isFinite(year) ? year : null,
        });
      });
      if (items.length > 0) {
        noteLegOk("kitsu");
        return { items, source: "kitsu" };
      }
    } catch {
      noteLegFail("kitsu");
    }
  }

  return null;
}

/** Inspection helper for health/diag routes. */
export function fallbackStats() {
  return {
    enabled: !FALLBACK_OFF,
    malConfigured: MalClient.isMalEnabled(),
    legs: ["mal", "jikan", "kitsu"].map((leg) => ({
      leg,
      available: legAvailable(leg),
      failStreak: legFailStreak.get(leg) ?? 0,
      openUntil: legOpenUntil.get(leg) ?? 0,
    })),
  };
}
