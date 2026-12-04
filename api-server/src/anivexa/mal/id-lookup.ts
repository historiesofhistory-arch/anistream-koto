// ─────────────────────────────────────────────────────────────────────────────
// AniList ↔ MAL ID lookup — ARM-first
// ─────────────────────────────────────────────────────────────────────────────
//
// The user spec says "URL should be anilist everything should be anilist" —
// so the frontend URLs stay /anime/:anilistId and /watch/:anilistId/:epId
// forever. When a data source needs MAL IDs (or returns them), we translate
// at the boundary.
//
// STRATEGY (2026-11-02 rewrite — the "fallback that needed AniList" bug):
//   1. ARM (relations.yuna.moe) FIRST — a static anilist↔mal↔kitsu mapping
//      service that works exactly when AniList doesn't. Results are cached
//      forever (ID mappings never change). This is the whole point: during
//      an AniList outage/429 storm the translation still succeeds, so the
//      MAL/Jikan/Kitsu fallback legs can actually fire.
//   2. AniList GraphQL as SECONDARY (Media.idMal / Media(idMal:)) — one
//      cheap query when AniList is healthy and ARM lacks the mapping.
//
// Caching rules (the old version poisoned itself here):
//   • Definitive answers (ARM 404 / ARM empty / AniList 200 with no idMal)
//     → cached permanently as null.
//   • Transport failures (timeout, 5xx, 429, network) → NOT cached, so the
//     next call retries immediately. (The old code negative-cached AniList
//     failures for 1 hour — an outage disabled the fallback long after
//     AniList recovered.)
//
// All public caches are simple Maps — permanent because mappings are
// immutable, and in-flight calls for the same ID coalesce inside armIds().

import { armIds } from "../../lib/arm-ids.js";

const ANILIST_GRAPHQL = "https://graphql.anilist.co";
const UA = "Mozilla/5.0 (compatible; AniStream/1.0)";

// ── permanent caches ────────────────────────────────────────────────────────
const anilistToMal  = new Map<number, number | null>();
const malToAnilist  = new Map<number, number | null>();

// ── AniList secondary legs (used only when ARM has no mapping) ──────────────

type AlResult = { ok: true; id: number | null } | { ok: false };

async function alIdMal(anilistId: number): Promise<AlResult> {
  const query = `query($id: Int) { Media(id: $id, type: ANIME) { id idMal } }`;
  try {
    const res = await fetch(ANILIST_GRAPHQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
      body: JSON.stringify({ query, variables: { id: anilistId } }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return { ok: false }; // 429/5xx — retryable, NOT cached
    const json = (await res.json()) as {
      data?: { Media?: { id: number; idMal?: number | null } | null };
      errors?: { message: string }[];
    };
    if (json.errors?.length) return { ok: false };
    const media = json.data?.Media;
    if (media?.id) return { ok: true, id: media.idMal ?? null };
    // 200 with Media=null: AniList says the anime doesn't exist — definitive
    return { ok: true, id: null };
  } catch {
    return { ok: false };
  }
}

async function alReverse(malId: number): Promise<AlResult> {
  const query = `query($malId: Int) { Media(idMal: $malId, type: ANIME) { id idMal } }`;
  try {
    const res = await fetch(ANILIST_GRAPHQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
      body: JSON.stringify({ query, variables: { malId } }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return { ok: false };
    const json = (await res.json()) as {
      data?: { Media?: { id: number; idMal?: number | null } | null };
      errors?: { message: string }[];
    };
    if (json.errors?.length) return { ok: false };
    const media = json.data?.Media;
    if (media?.id) return { ok: true, id: media.id };
    return { ok: true, id: null };
  } catch {
    return { ok: false };
  }
}

// ── public API (same signatures the routes/mapper already use) ──────────────

/**
 * Translate an AniList ID → MAL ID.
 * Returns null if this anime has no MAL entry (caller treats null as
 * "this source can't serve this anime"). ARM-first; AniList secondary.
 */
export async function anilistIdToMalId(anilistId: number): Promise<number | null> {
  if (!Number.isFinite(anilistId) || anilistId <= 0) return null;
  if (anilistToMal.has(anilistId)) return anilistToMal.get(anilistId) ?? null;

  // 1) ARM — AniList-free (works during AniList outages — the entire point)
  const arm = await armIds("anilist", anilistId);
  if (arm) {
    const mal = arm.myanimelist ?? null;
    anilistToMal.set(anilistId, mal);
    if (mal != null && !malToAnilist.has(mal)) malToAnilist.set(mal, anilistId);
    return mal;
  }

  // 2) AniList idMal (secondary — only when ARM was unreachable/unmapped)
  const r = await alIdMal(anilistId);
  if (r.ok) {
    anilistToMal.set(anilistId, r.id);
    if (r.id != null && !malToAnilist.has(r.id)) malToAnilist.set(r.id, anilistId);
    return r.id;
  }
  return null; // both legs unavailable — uncached, retried next call
}

/**
 * Translate a MAL ID → AniList ID (used when a MAL/Jikan search or ranking
 * returns mal_ids and the frontend cards need anilist_ids for their URLs).
 * ARM-first; AniList reverse lookup secondary.
 */
export async function malIdToAnilistId(malId: number): Promise<number | null> {
  if (!Number.isFinite(malId) || malId <= 0) return null;
  if (malToAnilist.has(malId)) return malToAnilist.get(malId) ?? null;

  // 1) ARM
  const arm = await armIds("myanimelist", malId);
  if (arm) {
    const al = arm.anilist ?? null;
    malToAnilist.set(malId, al);
    if (al != null && !anilistToMal.has(al)) anilistToMal.set(al, malId);
    return al;
  }

  // 2) AniList reverse
  const r = await alReverse(malId);
  if (r.ok) {
    malToAnilist.set(malId, r.id);
    if (r.id != null && !anilistToMal.has(r.id)) anilistToMal.set(r.id, malId);
    return r.id;
  }
  return null;
}

/**
 * Batch translate MAL IDs → AniList IDs (same order as the input, missing
 * mappings become null). Each id goes through malIdToAnilistId — ARM lookups
 * run in parallel (arm-ids caps concurrency at 5) and are cached forever,
 * so steady-state batches of known anime resolve instantly from memory.
 */
export async function malIdsToAnilistIds(malIds: number[]): Promise<(number | null)[]> {
  return Promise.all(malIds.map((id) => malIdToAnilistId(id)));
}
