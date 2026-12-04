// Multi-source AniList → TMDB resolver (user spec: AniBridge + Fribb + Simkl).
//
// WHY THREE SOURCES: each maps AniList entries to TMDB with different
// coverage and different failure modes. Solo Leveling Season 2 proved the
// need live: Fribb AND AniBridge AND Simkl all map AniList 176496 →
// TMDB 127532 SEASON 2 (a season of the SAME TMDB entry — not a separate
// show), and the AnimeDekho series page numbers S2 as 1-13 (relative).
// Ignoring the season is exactly what made "Solo Leveling S2 load Season 1".
//
// SOURCES
//   1. AniBridge  (github.com/anibridge/anibridge-mappings, daily releases)
//      Episode-level:  anilist:{id} → { "tmdb_show:{tmdb}:s{N}": {"src": "dst"},
//      "tmdb_movie:{tmdb}": {...} }. The source range that covers our episode
//      tells us BOTH the TMDB season AND the target episode number — including
//      whether the TMDB entry numbers seasons absolutely (Naruto Shippuden
//      s2 = 33-53) or relatively (Solo Leveling s2 = 1-13). AnimeDekho's own
//      season buckets mirror TMDB numbering, so this is the most precise
//      source and therefore has FIRST priority.
//   2. Fribb      (raw.githubusercontent.com/Fribb/anime-lists/…anime-list-full.json)
//      Entry-level: anilist_id → themoviedb_id {tv|movie} + season {tmdb,tvdb}
//      + simkl_id + mal_id. Huge coverage, plain JSON, no auth.
//   3. Simkl      (api.simkl.com, client_id required — user-supplied key)
//      /search/id?anilist={id} → simkl id → /anime/{simkl_id} → full ids
//      {anilist, tmdb, tvdb, mal, imdb...} + titles. Cloudflare-edge-cached,
//      official "two-step" flow per docs. Used as an independent
//      cross-check + as the tie-breaker when the other two disagree.
//
// OUTPUT: resolveAniListMapping(anilistId, epNum) →
//   { anilistId, candidates: [ { tmdbId, season, isMovie, targetEp, votes,
//     sources: {anibridge,fribb,simkl} } ] (best-first), sources: {...raw} }
// The PROVIDER walks candidates best-first and accepts the first one whose
// AnimeDekho embed page title matches the requested show (catches stale
// mappings — e.g. a TMDB id that AnimeDekho actually serves as a different
// show). Confidence = votes count.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const SIMKL_CLIENT_ID =
  "40903f4d1e421298bd84d121e01f049f4bacb0adf9997823e40c4c401d73844a";

const ANIBRIDGE_URL =
  "https://github.com/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json";
const FRIBB_URL =
  "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";

const DATASET_TTL = 24 * 60 * 60 * 1000; // datasets: 24h
const SIMKL_TTL = 24 * 60 * 60 * 1000; // per-id simkl records: 24h

// ── dataset caches ──────────────────────────────────────────────────────────

let anibridgeIndex = null; // Map anilistId → [{tmdb, season, ranges:[[s,e,d1,d2]], isMovie}]
let anibridgeInflight = null;
let anibridgeLoadedAt = 0;

async function getAniBridge() {
  if (anibridgeIndex && Date.now() - anibridgeLoadedAt < DATASET_TTL) return anibridgeIndex;
  if (anibridgeInflight) return anibridgeInflight;
  anibridgeInflight = (async () => {
    const r = await fetch(ANIBRIDGE_URL, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      redirect: "follow",
    }).catch(() => null);
    if (!r || !r.ok) throw new Error(`AniBridge fetch failed: HTTP ${r?.status ?? "network"}`);
    const raw = await r.json();
    // Compact index: only what the resolver needs, then let the 9MB raw object go.
    const idx = new Map();
    for (const key of Object.keys(raw)) {
      if (!key.startsWith("anilist:")) continue;
      const anilistId = Number(key.slice(8));
      if (!Number.isFinite(anilistId)) continue;
      const targets = raw[key];
      const list = [];
      for (const tKey of Object.keys(targets)) {
        let tmdb = 0;
        let season = null;
        let isMovie = false;
        let m = tKey.match(/^tmdb_show:(\d+):s(\d+)$/);
        if (m) { tmdb = Number(m[1]); season = Number(m[2]); }
        else {
          m = tKey.match(/^tmdb_movie:(\d+)$/);
          if (!m) continue; // anidb/mal/tvdb targets — not needed here
          tmdb = Number(m[1]); isMovie = true;
        }
        // ranges: [[srcFrom, srcTo, dstFrom, dstTo], …]
        const ranges = [];
        for (const rk of Object.keys(targets[tKey])) {
          const rm = rk.match(/^(\d+)(?:-(\d+))?$/);
          if (!rm) continue;
          const srcFrom = Number(rm[1]);
          const srcTo = rm[2] ? Number(rm[2]) : srcFrom;
          // dst "x[-y][,x2[-y2]…][|ratio]" — take the first segment
          const dst = String(targets[tKey][rk]).split("|")[0].split(",")[0];
          const dm = dst.match(/^(\d+)(?:-(\d+))?$/);
          if (!dm) continue;
          const dstFrom = Number(dm[1]);
          const dstTo = dm[2] ? Number(dm[2]) : dstFrom;
          ranges.push([srcFrom, srcTo, dstFrom, dstTo]);
        }
        ranges.sort((a, b) => a[0] - b[0]);
        list.push({ tmdb, season, isMovie, ranges });
      }
      if (list.length) idx.set(anilistId, list);
    }
    anibridgeIndex = idx;
    anibridgeLoadedAt = Date.now();
    return idx;
  })();
  try {
    return await anibridgeInflight;
  } finally {
    anibridgeInflight = null;
  }
}

let fribbIndex = null; // Map anilistId → [{tmdb, isMovie, season, simklId}]
let fribbInflight = null;
let fribbLoadedAt = 0;

async function getFribb() {
  if (fribbIndex && Date.now() - fribbLoadedAt < DATASET_TTL) return fribbIndex;
  if (fribbInflight) return fribbInflight;
  fribbInflight = (async () => {
    const r = await fetch(FRIBB_URL, { headers: { "User-Agent": UA } }).catch(() => null);
    if (!r || !r.ok) throw new Error(`Fribb fetch failed: HTTP ${r?.status ?? "network"}`);
    const data = await r.json();
    const idx = new Map();
    for (const e of data) {
      const anilistId = Number(e.anilist_id);
      if (!Number.isFinite(anilistId)) continue;
      const raw = e.themoviedb_id;
      let tmdb = 0;
      let isMovie = false;
      if (typeof raw === "number") {
        tmdb = raw;
        isMovie = String(e.type || "").toUpperCase() === "MOVIE";
      } else if (raw && typeof raw === "object") {
        if (raw.movie) { tmdb = Number(raw.movie); isMovie = true; }
        else if (raw.tv) { tmdb = Number(raw.tv); isMovie = false; }
      }
      if (!tmdb) continue;
      const season =
        e.season && typeof e.season === "object"
          ? Number(e.season.tmdb ?? e.season.tvdb)
          : Number(e.season);
      const entry = {
        tmdb,
        isMovie,
        season: Number.isFinite(season) && season > 0 ? season : null,
        simklId: Number(e.simkl_id) || null,
        malId: Number(e.mal_id) || null,
      };
      const prev = idx.get(anilistId);
      if (prev) prev.push(entry); else idx.set(anilistId, [entry]);
    }
    fribbIndex = idx;
    fribbLoadedAt = Date.now();
    return idx;
  })();
  try {
    return await fribbInflight;
  } finally {
    fribbInflight = null;
  }
}

// ── Simkl (two-step official flow, edge-cached) ─────────────────────────────

const simklCache = new Map(); // anilistId → { record | null, at }

async function getSimkl(anilistId) {
  const hit = simklCache.get(anilistId);
  if (hit && Date.now() - hit.at < SIMKL_TTL) return hit.record;
  const record = await (async () => {
    try {
      // Step 1: /search/id (legacy but one call; returns [{ids:{simkl,slug},...}])
      const r1 = await fetch(
        `https://api.simkl.com/search/id?anilist=${anilistId}&client_id=${SIMKL_CLIENT_ID}`,
        { headers: { "User-Agent": UA, Accept: "application/json", "simkl-api-key": SIMKL_CLIENT_ID } },
      ).catch(() => null);
      if (!r1 || !r1.ok) return null;
      const arr = await r1.json().catch(() => null);
      const simklId = Number(arr?.[0]?.ids?.simkl) || 0;
      if (!simklId) return null;
      // Step 2: /anime/{simklId} — full record with cross-ids + titles
      const r2 = await fetch(
        `https://api.simkl.com/anime/${simklId}?client_id=${SIMKL_CLIENT_ID}`,
        { headers: { "User-Agent": UA, Accept: "application/json", "simkl-api-key": SIMKL_CLIENT_ID } },
      ).catch(() => null);
      if (!r2 || !r2.ok) return null;
      const rec = await r2.json().catch(() => null);
      if (!rec || !rec.ids) return null;
      const ids = rec.ids;
      // traktslug "season-2-arise-from-the-shadow" → season hint
      const seasonHint = Number(String(ids.traktslug || "").match(/^season-(\d+)/)?.[1] || 0) || null;
      return {
        simklId,
        tmdbId: Number(ids.tmdb) || null,
        tvdbId: Number(ids.tvdb) || null,
        anilistEcho: Number(ids.anilist) || null,
        title: rec.title || null,
        titleEn: rec.en_title || rec.title_en || null,
        year: rec.year || null,
        seasonHint,
        episodes: rec.total_episodes ?? null,
      };
    } catch {
      return null;
    }
  })();
  simklCache.set(anilistId, { record, at: Date.now() });
  return record;
}

// ── AniList franchise position (TV-season index) ────────────────────────────
//
// The season numbers from Fribb/Simkl are ENTRY-LEVEL and frequently useless
// for sequel entries: for The Apothecary Diaries they claim "season 1" for
// S1, S2 AND S3 (all three AniList entries map to TMDB 220542, and the
// entry-level season field just echoes 1). Blindly trusting it made the
// provider serve Season 1 videos for Season 3 requests.
//
// The one source that ALWAYS knows which season the user is looking at is
// AniList's own PREQUEL chain: walking backwards and counting TV-format
// ancestors gives the entry's true position in the franchise (S3 → 3).
// Non-TV prequels (specials/ONAs like MONSTERS before One Piece) are NOT
// counted, so One Piece stays position 1.
//
// SPLIT-COUR ENTRIES (2026-10-11, the Re:Zero S2P2 fix): AniList splits one
// broadcast season into separate entries when it airs in parts — "Re:ZERO
// … Season 2" (13 eps) + "… Season 2 Part 2" (12 eps) are BOTH TMDB season 2
// (s2 1-25 combined). Counting every TV prequel made Part 2 land on position
// 3 → the provider served SEASON 3 episode 1 for a Season 2 Part 2 request.
// Now a hop is only a NEW season when the entry is NOT a split-cour
// continuation of its prequel: the entry title carries a Part/Cour marker
// ("Part 2", "2nd Part", "Cour 3", "Final Part") AND its season/part-stripped
// core title equals the prequel's. For split-cour continuations we also
// accumulate `courOffset` — the prequel parts' episode counts — because the
// entry's OWN episode numbers restart at 1 while TMDB/the sites number the
// combined season continuously (S2P2 ep 1 = combined S2E14 = prequel 13 + 1).
//
// Each hop is one GraphQL call; node edges are cached for 24h so the whole
// franchise shares the walk (S1/S2/S3 hit the same cached nodes).

const POSITION_Q = `query($id: Int) {
  Media(id: $id, type: ANIME) {
    id format episodes
    title { english romaji }
    relations {
      edges {
        relationType(version: 2)
        node { id type format episodes title { english romaji } }
      }
    }
  }
}`;

const NODE_TTL = 24 * 60 * 60 * 1000;
const nodeCache = new Map(); // anilistId → { prequelId, prequelIsTV, prequelTitle, prequelEpisodes, ownTitle, at }

async function fetchNodeEdges(anilistId) {
  const hit = nodeCache.get(anilistId);
  if (hit && Date.now() - hit.at < NODE_TTL) return hit;
  const rec = await (async () => {
    try {
      const r = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
        body: JSON.stringify({ query: POSITION_Q, variables: { id: anilistId } }),
      }).catch(() => null);
      if (!r || !r.ok) return { prequelId: null, prequelIsTV: false };
      const d = await r.json().catch(() => null);
      const media = d?.data?.Media;
      const edges = media?.relations?.edges ?? [];
      const pre = edges.find((e) => e.relationType === "PREQUEL" && e.node?.type === "ANIME");
      return {
        ownTitle: media?.title?.english || media?.title?.romaji || "",
        prequelId: pre?.node?.id ?? null,
        prequelIsTV: pre?.node?.format === "TV",
        prequelTitle: pre?.node?.title?.english || pre?.node?.title?.romaji || "",
        prequelEpisodes: Number(pre?.node?.episodes) || 0,
      };
    } catch {
      return { prequelId: null, prequelIsTV: false };
    }
  })();
  nodeCache.set(anilistId, { ...rec, at: Date.now() });
  return { ...rec, at: Date.now() };
}

// ── split-cour detection ─────────────────────────────────────────────────────

/** Season/part tokens stripped for title comparison — "Re:ZERO … Season 2
 * Part 2" and "Re:ZERO … Season 2" both normalize to "rezerostarting…". */
function normCoreTitle(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[:(].*$/, "")
    .replace(/\b(season|series|part|cour|final)\s*\d+\b/g, " ")
    .replace(/\b\d+(st|nd|rd|th)\s+(season|part)\b/g, " ")
    .replace(/\b(ii|iii|iv|vi|vii|viii|ix|xi|xii)\b/g, " ")
    .replace(/\b(tv|anime|theanimation|hindi|dub|sub)\b/g, " ")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

/** "… Part 2" / "2nd Part" / "Cour 2" / "Final Part" — a continuation of the
 * SAME broadcast season, not a new one. Deliberately conservative: plain
 * "Final Season" or subtitled sequels ("…Ultra Romantic") do NOT match. */
const SPLIT_COUR_RE =
  /\b(?:part|cour)\s*(?:2|3|ii|iii|two|three|final)\b|\b(?:2nd|3rd|second|third|final)\s+(?:part|cour)\b/i;

/** Is `entryTitle` a split-cour continuation of its prequel `prequelTitle`? */
function isSplitCourOf(entryTitle, prequelTitle) {
  if (!entryTitle || !prequelTitle) return false;
  if (!SPLIT_COUR_RE.test(entryTitle)) return false;
  const a = normCoreTitle(entryTitle);
  const b = normCoreTitle(prequelTitle);
  return !!a && !!b && a === b;
}

/**
 * Split-cour-aware TV-season index + same-season episode offset.
 * Returns { position, courOffset }:
 *   position    — the entry's TV-season index (S3 → 3; Re:Zero S2P2 → 2)
 *   courOffset  — episodes of the EARLIER parts of the same broadcast season
 *                 (S2P2 → 13: its ep 1 is the combined season's ep 14)
 * `courOffset` only accumulates across split-cour hops reached from the
 * REQUESTED entry before any normal (new-season) hop — S3 of the same
 * franchise gets offset 0, not 13.
 */
async function getFranchisePosition(anilistId) {
  let position = 1;
  let courOffset = 0;
  let accumulating = true;
  let currentId = Number(anilistId);
  const seen = new Set();
  for (let hop = 0; hop < 12; hop++) {
    if (!Number.isFinite(currentId) || seen.has(currentId)) break; // cycle guard
    seen.add(currentId);
    const node = await fetchNodeEdges(currentId);
    if (!node.prequelId) break;
    if (node.prequelIsTV) {
      if (isSplitCourOf(node.ownTitle, node.prequelTitle)) {
        if (accumulating) courOffset += node.prequelEpisodes;
      } else {
        position++;
        accumulating = false;
      }
    }
    currentId = Number(node.prequelId);
  }
  return { position, courOffset };
}

// ── resolver ────────────────────────────────────────────────────────────────

/**
 * Resolve an AniList id (+ episode) to TMDB candidates, best-first.
 * Returns { anilistId, ep, sources, candidates, franchisePosition } — never
 * throws; on total failure candidates is [] (caller reports unavailability).
 *
 * franchisePosition = the entry's TV-season index in its AniList franchise
 * (S3 → 3). The PROVIDER uses it to override the (often stale, "season 1")
 * entry-level season when no episode-level AniBridge mapping exists — that
 * is what keeps "Season 3 in Hindi" from silently serving Season 1 videos.
 */
export async function resolveAniListMapping(anilistId, epNum) {
  const anilistIdN = Number(anilistId);
  const ep = Number(epNum) || 1;
  const sources = { anibridge: null, fribb: null, simkl: null };

  const [anibridge, fribb] = await Promise.all([
    getAniBridge().then((idx) => idx.get(anilistIdN) ?? null).catch(() => null),
    getFribb().then((idx) => idx.get(anilistIdN) ?? null).catch(() => null),
  ]);
  const [simkl, franchisePos] = await Promise.all([
    getSimkl(anilistIdN).catch(() => null),
    getFranchisePosition(anilistIdN).catch(() => ({ position: 1, courOffset: 0 })),
  ]);
  const franchisePosition = franchisePos.position;
  const courOffset = franchisePos.courOffset;

  // vote bucket: tmdbId → { votes, season, targetEp, isMovie, sources:Set }
  const buckets = new Map();
  const addVote = (tmdbId, { season = null, targetEp = null, isMovie = false, src }) => {
    if (!tmdbId) return;
    let b = buckets.get(tmdbId);
    if (!b) { b = { tmdbId, votes: 0, season: null, targetEp: null, isMovie, sources: new Set() }; buckets.set(tmdbId, b); }
    b.votes++;
    b.sources.add(src);
    if (season != null && b.season == null) b.season = season;
    if (isMovie) b.isMovie = true;
    if (targetEp != null && b.targetEp == null) b.targetEp = targetEp;
    return b;
  };

  // 1 — AniBridge (episode-level: the range covering ep gives season + target ep)
  //
  // One AniList entry can map to MULTIPLE TMDB targets for the same show —
  // Solo Leveling S2 (176496) carries BOTH tmdb_show:127532:s1 ("1-13"→"13-25",
  // the combined-season interpretation) AND tmdb_show:127532:s2 ("1-13"→"1-13",
  // the true season). When several targets cover the episode we prefer the one
  // whose SEASON agrees with Fribb's entry-level season — cross-source
  // agreement beats single-source order. This is what makes 176496 resolve to
  // key 2-1 instead of the quirky 1-13.
  if (anibridge) {
    sources.anibridge = anibridge.map((t) => ({
      tmdb: t.tmdb, season: t.season, isMovie: t.isMovie,
      ranges: t.ranges.map((r) => `${r[0]}${r[1] !== r[0] ? `-${r[1]}` : ""}→${r[2]}${r[3] !== r[2] ? `-${r[3]}` : ""}`),
    }));
    const fribbSeasonByTmdb = new Map();
    if (fribb) for (const e of fribb) {
      if (e.season && !fribbSeasonByTmdb.has(e.tmdb)) fribbSeasonByTmdb.set(e.tmdb, e.season);
    }
    const picks = new Map(); // tmdb → { t, targetEp }
    for (const t of anibridge) {
      if (t.isMovie) { if (!picks.has(t.tmdb)) picks.set(t.tmdb, { t, targetEp: null }); continue; }
      const range = t.ranges.find(([a, b]) => ep >= a && ep <= b);
      if (!range) continue;
      const targetEp = range[2] + (ep - range[0]);
      const cur = picks.get(t.tmdb);
      if (!cur) { picks.set(t.tmdb, { t, targetEp }); continue; }
      const fribbSeason = fribbSeasonByTmdb.get(t.tmdb) ?? null;
      if (fribbSeason != null && t.season === fribbSeason && cur.t.season !== fribbSeason) {
        picks.set(t.tmdb, { t, targetEp }); // season agreement wins
      }
    }
    for (const [tmdb, pick] of picks) {
      addVote(tmdb, { season: pick.t.season, targetEp: pick.targetEp, isMovie: pick.t.isMovie, src: "anibridge" });
    }
    // no covering range (ep beyond catalog) → still register the ids
    if (!picks.size && anibridge.length) {
      const t = anibridge[0];
      addVote(t.tmdb, { season: t.season, targetEp: null, isMovie: t.isMovie, src: "anibridge" });
    }
  }

  // 2 — Fribb
  if (fribb) {
    sources.fribb = fribb;
    for (const e of fribb) {
      addVote(e.tmdb, { season: e.season, isMovie: e.isMovie, src: "fribb" });
    }
  }

  // 3 — Simkl
  if (simkl) {
    sources.simkl = {
      simklId: simkl.simklId, tmdbId: simkl.tmdbId, tvdbId: simkl.tvdbId,
      anilistEcho: simkl.anilistEcho, title: simkl.titleEn || simkl.title,
      seasonHint: simkl.seasonHint, episodes: simkl.episodes,
    };
    if (simkl.tmdbId) addVote(simkl.tmdbId, { season: simkl.seasonHint, src: "simkl" });
  }

  const candidates = [...buckets.values()]
    .sort((a, b) => b.votes - a.votes)
    .map((b) => ({
      tmdbId: b.tmdbId,
      season: b.season,
      isMovie: b.isMovie,
      targetEp: b.targetEp,
      votes: b.votes,
      sources: [...b.sources],
    }));

  return {
    anilistId: anilistIdN,
    ep,
    sources,
    candidates,
    // True TV-season index from AniList's PREQUEL chain (S3 → 3). Overrides
    // the entry-level `season` (stale "1" for sequels) when AniBridge's
    // episode-level mapping is absent — see providers/animedekho.js.
    franchisePosition,
    // Episodes of earlier parts when this entry is a split-cour continuation
    // (Re:Zero "Season 2 Part 2" → 13): the entry's ep 1 is the combined
    // season's ep 14. Providers add this to the entry-local episode number
    // before matching a combined-season bucket.
    courOffset,
  };
}

/** Debug/inspection helper for the lab page. */
export async function mappingStats() {
  const [anibridge, fribb] = await Promise.all([
    getAniBridge().then((idx) => idx.size).catch(() => null),
    getFribb().then((idx) => idx.size).catch(() => null),
  ]);
  return {
    anibridgeEntries: anibridge,
    fribbEntries: fribb,
    simklCached: simklCache.size,
    anibridgeUrl: ANIBRIDGE_URL,
    fribbUrl: FRIBB_URL,
    simklClientId: SIMKL_CLIENT_ID.slice(0, 12) + "…",
  };
}
