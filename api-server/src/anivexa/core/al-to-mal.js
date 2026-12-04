// AniList → MyAnimeList ID resolver.
//
// Megaplay's library is indexed by MAL ids — their /stream/mal/{malId}/…
// route maps to uploads more accurately than /stream/ani/{anilistId}/…,
// so providers resolve the AniList id to a MAL id before hitting megaplay.
// The site itself stays 100% AniList-driven (metadata, URLs, request
// format) — this mapping is purely internal to the stream providers.
//
// Resolution chain:
//   1. AniList GraphQL  Media(id){ idMal }  — authoritative, no auth needed
//   2. ARM (Anime Relations Map) public API — best-effort fallback for the
//      rare entries where AniList has no idMal
//
// Caching: a positive mapping is permanent (id relations never change), a
// miss is cached for 10 minutes only (so a temporarily failing lookup
// isn't remembered forever).

const ANILIST_GQL = "https://graphql.anilist.co";
const ARM_URL = "https://armkai.vercel.app/api/search?type=anilist&id=";

const CACHE_TTL_HIT = Number.POSITIVE_INFINITY; // mappings are permanent
const CACHE_TTL_MISS = 10 * 60_000; // 10 minutes

const cache = new Map(); // anilistId:number → { malId:number|null, expires:number }

async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fromAniList(anilistId) {
  try {
    const res = await fetchWithTimeout(ANILIST_GQL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        query: "query ($id: Int) { Media(id: $id) { id idMal } }",
        variables: { id: anilistId },
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const idMal = j?.data?.Media?.idMal;
    return typeof idMal === "number" && idMal > 0 ? idMal : null;
  } catch {
    return null;
  }
}

async function fromArm(anilistId) {
  try {
    const res = await fetchWithTimeout(ARM_URL + anilistId, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const j = await res.json();
    const row = Array.isArray(j) ? j[0] : j;
    const mal = row?.mal_id ?? row?.myAnimeList_id ?? row?.MalID;
    return typeof mal === "number" && mal > 0 ? mal : null;
  } catch {
    return null;
  }
}

/**
 * Resolve an AniList media id to its MyAnimeList id.
 * @param {number} anilistId
 * @returns {Promise<number|null>} MAL id, or null when no mapping exists.
 */
export async function anilistToMal(anilistId) {
  const id = Number(anilistId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const hit = cache.get(id);
  if (hit && (hit.expires === Number.POSITIVE_INFINITY || hit.expires > Date.now())) {
    return hit.malId;
  }

  let malId = await fromAniList(id);
  if (malId === null) malId = await fromArm(id);

  cache.set(id, {
    malId,
    expires: malId === null ? Date.now() + CACHE_TTL_MISS : CACHE_TTL_HIT,
  });
  return malId;
}
