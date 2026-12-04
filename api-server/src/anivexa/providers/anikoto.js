// ─────────────────────────────────────────────────────────────────────────────
// AniKoto provider — the app's PLUM server (anikototv.bz).
// @ts-nocheck
//
// AniKoto (https://anikototv.bz, e.g. /watch/devils-crest-dd6f6/ep-6) plays
// its episodes on megaplay.buzz /videojs/stream/s-2/… embed pages — the SAME
// s-2 stream id KotoPlay uses, but served through megaplay's VIDEOJS /
// Vidstack player (KotoPlay's Kiwi player is the anitube/JW one at
// /stream/s-2/…?anitube=true&atpv=51 — literally different, per the user).
// The stream handler wraps that embed in our /koto.to relay with the
// anichi.to brand marker (AniKoto's OLD domain — user spec 2026-12-04),
// so the SAME unsafe-referrer trick applies (megaplay sees a
// whitelisted-brand referrer → zero ad scripts).
//
// Resolution flow (server-side):
//   1. anilistId → slug — FAST PATH: AniKoto is KotoPlay's sister site with
//      an IDENTICAL slug space (verified live: kotoplay's one-piece-odmau
//      resolves on anikototv.bz too), so the koto-client's mapping cache
//      hands us the slug and GET /watch/{slug} confirms it (404 → miss).
//   2. SLOW PATH: AniZip (titles + mal_id) → Jikan (type/year for scoring)
//      → anikoto search → scored best candidate → /watch/{slug} → showId.
//   3. /ajax/episode/list/{showId} → ALL episodes in ONE response (one
//      piece: 1180 anchors) → epMap {epNum → {ids, hasSub, hasDub, mal}}
//      cached permanently per anilistId.
//   4. /ajax/server/list?servers={ids} → sub/dub server items
//      ("Vidstream-2"/"Vidstream-1").
//   5. /ajax/server?get={linkId} → the megaplay.buzz embed URL (bare
//      /stream/s-2/… form) → forced into AniKoto's actual /videojs/… player
//      form → returned as an EMBED stream (the relay wraps it with the
//      anichi.to brand — same trick as KotoPlay, different domain).
// ─────────────────────────────────────────────────────────────────────────────

import { json } from "../core/new-provider-utils.js";
import { resolveKotoByAnilistId } from "../koto/koto-client.js";

const ANIKOTO = "https://anikototv.bz";
const ANIZIP  = "https://api.ani.zip/mappings";
const JIKAN4  = "https://api.jikan.moe/v4";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ── HTTP helpers ─────────────────────────────────────────────────────────────

async function httpGet(url, headers = {}, timeoutMs = 12_000) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,*/*", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

async function getJSON(url, headers = {}, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json, */*", ...headers },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.status === 429 && attempt < retries) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    return res.json();
  }
  throw new Error(`HTTP 429 fetching ${url} (exhausted retries)`);
}

// ── Show resolution ──────────────────────────────────────────────────────────

/** /watch/{slug} page → the show's data-id (null on 404 / missing). */
async function anikotoShowBySlug(slug) {
  try {
    const html = await httpGet(`${ANIKOTO}/watch/${encodeURIComponent(slug)}`, {
      Referer: `${ANIKOTO}/`,
    });
    const m = html.match(/data-id="(\d+)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Search-candidate extraction from anikoto's ajax search + filter page HTML. */
function extractSearchCandidates(html) {
  const results = [];
  const re = /<a class="item" href="https?:\/\/[^"\/]+\/watch\/([^"]+)"([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const block = m[2];
    const enM   = block.match(/class="name d-title"[^>]*>([^<]*)</);
    const jpM   = block.match(/data-jp="([^"]*)"/);
    const yearM = block.match(/<span class="dot">(\d{4})<\/span>/);
    const typeM = block.match(/<span class="dot">(TV|Movie|OVA|ONA|Special)<\/span>/);
    results.push({
      slug:    m[1],
      titleEn: enM ? enM[1].trim() : "",
      titleJp: jpM ? jpM[1].trim() : "",
      year:    yearM ? yearM[1] : "",
      type:    typeM ? typeM[1] : "",
    });
  }
  return results;
}

/** Search anikoto for a keyword (ajax search + full filter page, dedup by slug). */
async function searchAnikoto(keyword) {
  if (!keyword) return [];
  const [ajax, filter] = await Promise.allSettled([
    getJSON(
      `${ANIKOTO}/ajax/anime/search?keyword=${encodeURIComponent(keyword)}`,
      { "X-Requested-With": "XMLHttpRequest", Referer: `${ANIKOTO}/` },
    ),
    httpGet(`${ANIKOTO}/filter?keyword=${encodeURIComponent(keyword)}`, {
      Referer: `${ANIKOTO}/`,
    }),
  ]);
  const results = [];
  if (ajax.status === "fulfilled") {
    results.push(...extractSearchCandidates(ajax.value?.result?.html ?? ""));
  }
  if (filter.status === "fulfilled") {
    for (const m of filter.value.matchAll(
      /<a class="name d-title" href="https?:\/\/[^"\/]+\/watch\/([^"/]+)(?:\/ep-\d+)?" data-jp="([^"]*)">([\s\S]*?)<\/a>/g,
    )) {
      results.push({
        slug:    m[1],
        titleEn: m[3].replace(/<[^>]*>/g, "").trim(),
        titleJp: m[2].trim(),
        year:    "",
        type:    "",
      });
    }
  }
  const seen = new Set();
  return results.filter((r) => {
    if (!r.slug || seen.has(r.slug)) return false;
    seen.add(r.slug);
    return true;
  });
}

function normTitle(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Score a search candidate against Jikan's show metadata (higher = better). */
function scoreCandidate(c, jikan) {
  let score = 0;
  const normEn  = normTitle(jikan?.title_english ?? jikan?.title ?? "");
  const normJp  = normTitle(jikan?.title_japanese ?? "");
  const normRom = normTitle(jikan?.title ?? "");
  const cEn = normTitle(c.titleEn), cJp = normTitle(c.titleJp);
  if (normEn && cEn === normEn) score += 50;
  else if (normRom && cEn === normRom) score += 45;
  else if (normEn && cEn.startsWith(normEn)) score += 15;
  if (normJp && cJp === normJp) score += 40;
  else if (normRom && cJp === normRom) score += 35;
  const jikanType = jikan?.type ?? "";
  if (c.type && jikanType) {
    if (c.type.toLowerCase() === jikanType.toLowerCase()) score += 20;
    else score -= 30;
  }
  const jikanYear = jikan?.year ?? (jikan?.aired?.from ? new Date(jikan.aired.from).getFullYear() : null);
  if (c.year && jikanYear) {
    if (parseInt(c.year) === jikanYear) score += 20;
    else score -= 15;
  }
  return score;
}

// anilistId → { slug, showId, epMap } — permanent on success, short negative TTL.
const SHOWS = new Map();
const MISS_TTL = 5 * 60_000;

/** ALL of a show's episodes in one map: epNum → { ids, hasSub, hasDub, mal }. */
async function loadEpisodeMap(showId) {
  const data = await getJSON(`${ANIKOTO}/ajax/episode/list/${showId}`, {
    "X-Requested-With": "XMLHttpRequest",
    Referer: `${ANIKOTO}/`,
  });
  const html = data?.result ?? "";
  const map = new Map();
  for (const m of html.matchAll(/<a\s[^>]*data-id="[^"]*"[^>]*>/g)) {
    const tag = m[0];
    const get = (a) => tag.match(new RegExp(`data-${a}="([^"]*)"`))?.[1] ?? "";
    const num = parseInt(get("num"), 10);
    if (!num) continue;
    map.set(num, {
      ids:    get("ids"),
      hasSub: get("sub") === "1",
      hasDub: get("dub") === "1",
      mal:    get("mal"),
    });
  }
  return map;
}

/**
 * Resolve an AniList id on anikototv.bz.
 * Fast path: kotoplay slug (sister site, shared slug space) → /watch/{slug}.
 * Slow path: anizip + jikan + anikoto search + scored match.
 * @returns {Promise<{slug:string, showId:string, epMap:Map}|null>}
 */
async function resolveAnikoto(anilistId) {
  const id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const cached = SHOWS.get(id);
  if (cached) {
    if (cached.miss) {
      if (cached.expires > Date.now()) return null;
      SHOWS.delete(id); // expired negative — resolve again
    } else {
      return cached;
    }
  }

  // FAST PATH — kotoplay's mapping cache (the two sites share slugs).
  let slug = null;
  let showId = null;
  try {
    const r = await resolveKotoByAnilistId(id);
    if (r?.card?.slug) {
      const sid = await anikotoShowBySlug(r.card.slug);
      if (sid) {
        slug = r.card.slug;
        showId = sid;
      }
    }
  } catch {
    /* fall through to the search path */
  }

  // SLOW PATH — title search + scored match.
  if (!showId) {
    try {
      const zip = await getJSON(`${ANIZIP}?anilist_id=${id}`, {}, 1).catch(() => null);
      const titles = [
        zip?.titles?.en,
        zip?.titles?.["x-jat"],
        ...Object.values(zip?.titles ?? {}),
      ]
        .filter((t) => typeof t === "string" && t.trim())
        .filter((t, i, a) => a.indexOf(t) === i);
      const malId = zip?.mappings?.mal_id ?? null;
      const jikan = malId
        ? (await getJSON(`${JIKAN4}/anime/${malId}`, {}, 1).catch(() => null))?.data ?? null
        : null;

      const searches = await Promise.all(
        titles.slice(0, 3).map((t) => searchAnikoto(t).catch(() => [])),
      );
      const seen = new Set();
      const candidates = searches.flat().filter((c) => {
        if (seen.has(c.slug)) return false;
        seen.add(c.slug);
        return true;
      });
      if (candidates.length) {
        const scored = jikan
          ? candidates.map((c) => ({ ...c, score: scoreCandidate(c, jikan) }))
                        .sort((a, b) => b.score - a.score)
          : candidates.map((c) => ({ ...c, score: 0 }));
        for (const c of scored.slice(0, 3)) {
          const sid = await anikotoShowBySlug(c.slug);
          if (sid) {
            slug = c.slug;
            showId = sid;
            break;
          }
        }
      }
    } catch {
      /* unresolved below */
    }
  }

  if (!showId) {
    SHOWS.set(id, { miss: true, expires: Date.now() + MISS_TTL });
    return null;
  }

  const epMap = await loadEpisodeMap(showId).catch(() => new Map());
  const entry = { slug, showId, epMap, miss: false };
  SHOWS.set(id, entry);
  return entry;
}

/** Episodes map (lazy re-load when the cached copy came back empty). */
async function getEpisodes(entry) {
  if (entry.epMap.size) return entry.epMap;
  entry.epMap = await loadEpisodeMap(entry.showId).catch(() => new Map());
  return entry.epMap;
}

// ── Server resolution ────────────────────────────────────────────────────────

/**
 * Force a megaplay embed URL into AniKoto's VIDEOJS player form (user-verified
 * 2026-12-04): AniKoto's watch page embeds the /videojs/ (Vidstack) build,
 * NOT the bare /stream/s-2/… link its own /ajax/server?get= API returns.
 *
 *   https://megaplay.buzz/stream/s-2/{s_id}/{lang}
 *     → https://megaplay.buzz/videojs/stream/s-2/{s_id}/{lang}
 *
 * Query/fragment are preserved; already-videojs links and non-megaplay URLs
 * pass through untouched.
 */
function toVideojsEmbed(url) {
  if (!url) return url;
  try {
    const m = url.match(/^(https?:\/\/[^\/]+)\/(videojs\/)?(stream\/s-2\/\d+\/[a-z0-9]+)([?#].*)?$/i);
    if (m && !m[2]) return `${m[1]}/videojs/${m[3]}${m[4] ?? ""}`;
    return url;
  } catch {
    return url;
  }
}

/** anikoto server list → items for one audio track ({linkId, name}). */
async function anikotoServerItems(ids, audio) {
  const data = await getJSON(
    `${ANIKOTO}/ajax/server/list?servers=${encodeURIComponent(ids)}`,
    { "X-Requested-With": "XMLHttpRequest", Referer: `${ANIKOTO}/` },
  );
  const html = data?.result ?? "";
  const items = [];
  const typeRe = /<div class="type" data-type="(sub|dub)">([\s\S]*?)<\/ul>\s*<\/div>/g;
  let tm;
  while ((tm = typeRe.exec(html)) !== null) {
    if (tm[1] !== audio) continue;
    for (const li of tm[2].matchAll(/<li\s+([^>]*data-link-id[^>]*)>([\s\S]*?)<\/li>/g)) {
      const linkId = li[1].match(/data-link-id="([^"]+)"/)?.[1];
      const name = li[2].replace(/<[^>]+>/g, "").trim();
      if (linkId) items.push({ linkId, name });
    }
  }
  return items;
}

/** link-id → the megaplay.buzz embed URL (the Vidstream/Vidstack player). */
async function resolveEmbedUrl(linkId) {
  const data = await getJSON(`${ANIKOTO}/ajax/server?get=${encodeURIComponent(linkId)}`, {
    "X-Requested-With": "XMLHttpRequest",
    Referer: `${ANIKOTO}/`,
  });
  const url = data?.result?.url;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
}

// ── Provider handlers ────────────────────────────────────────────────────────

async function handleWatch(anilistId, audio, epNum) {
  const type = audio === "dub" ? "dub" : "sub"; // sub | dub (hin/tam/…/hsub → sub)
  const ep = Number(epNum) || 1;
  const empty = () =>
    json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });

  const entry = await resolveAnikoto(anilistId).catch(() => null);
  if (!entry) return empty();

  const eps = await getEpisodes(entry);
  const e = eps.get(ep);
  if (!e || (type === "dub" ? !e.hasDub : !e.hasSub)) return empty();

  // Server list for this episode+audio — prefer the Vidstream-2 player
  // (the modern Vidstack one), then any Vidstream, then anything.
  const items = await anikotoServerItems(e.ids, type).catch(() => []);
  const pick =
    items.find((i) => /vidstream-2/i.test(i.name)) ??
    items.find((i) => /vidstream/i.test(i.name)) ??
    items[0];
  if (!pick) return empty();

  const embedUrl = await resolveEmbedUrl(pick.linkId).catch(() => null);
  if (!embedUrl) return empty();

  // AniKoto plays through megaplay's VIDEOJS/Vidstack build — the raw
  // /ajax/server link is the bare /stream/s-2/… form, so force the
  // /videojs/… player the site's own watch page actually embeds.
  const videojsUrl = toVideojsEmbed(embedUrl);

  return json({
    anilistId: Number(anilistId),
    malId: e.mal ? Number(e.mal) : undefined,
    episode: ep,
    audio,
    isHardSub: false,
    languageName: type === "dub" ? "English" : "Japanese",
    streams: [{
      url: videojsUrl, // the stream handler wraps it in the /koto.to relay (r=anichi.to)
      type: "embed",
      server: pick.name,
      isActive: true,
    }],
  });
}

/** Per-episode audio availability — straight from the episode flags. */
export async function getAudioOptions(anilistId, epNum) {
  try {
    const entry = await resolveAnikoto(anilistId);
    if (!entry) return [];
    const eps = await getEpisodes(entry);
    const e = eps.get(Number(epNum));
    const out = [];
    if (e?.hasSub) out.push({ code: "sub", label: "Japanese" });
    if (e?.hasDub) out.push({ code: "dub", label: "English" });
    return out;
  } catch {
    return [];
  }
}

/** Provider fetch handler — route pattern is provider-name-generic. */
export function makeHandler() {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET,OPTIONS",
            "Access-Control-Allow-Headers": "*",
          },
        });
      }
      try {
        const m = url.pathname.match(
          /^\/watch\/[a-z0-9_-]+\/(\d+)\/(sub|dub|hsub|hin|tam|tel|ben|mal|mar|kan|kor)\/[a-z0-9_-]+-(\d+)\/?$/,
        );
        if (m) return await handleWatch(m[1], m[2], m[3]);
        return json({ error: "Not found" }, 404);
      } catch (err) {
        return json({ error: err.message, stack: err.stack }, 500);
      }
    },
  };
}
