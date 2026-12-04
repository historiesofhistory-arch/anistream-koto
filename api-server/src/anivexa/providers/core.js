// Core provider — Megaplay's clean player (Core server).
//
// Self-contained: no external embed API. Resolution flow (server-side):
//   1. AniList id → MAL id (core/al-to-mal.js, cached) — megaplay's library
//      is indexed by MAL ids, so the MAL route maps more accurately.
//   2. GET https://megaplay.buzz/stream/mal/{malId}/{ep}/{audio}
//      (falls back to /stream/ani/{anilistId}/… when no MAL mapping exists)
//      → parse the internal "realid" from the page's data-realid attribute
//      (iframe-follow fallback: the page may instead embed an iframe whose
//      src already carries the internal id, …/stream/s-2/{realid}/…).
//      NOTE: megaplay's /stream/… pages require a same-site Referer —
//      without it they serve a generic 410 error page — so every scrape
//      sends Referer: https://megaplay.buzz/.
//   3. Embed https://megaplay.buzz/stream/s-2/{realid}/{audio}
//      (the actual player — wrapped in our /anichi.to relay by the
//      stream handler so megaplay's CDN sees a whitelisted-domain referrer
//      and skips ads).
//
// realid resolution is cached 10 minutes per (route:id:ep:audio).

import { json } from "../core/new-provider-utils.js";
import { anilistToMal } from "../core/al-to-mal.js";

const MEGAPLAY = "https://megaplay.buzz";

// megaplay's /stream/… resolver pages 410 without a same-site referer
const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  referer: `${MEGAPLAY}/`,
};

const CACHE_TTL = 10 * 60_000; // 10 minutes
const realidCache = new Map(); // `${route}:${id}:${ep}:${audio}` → { realid, expires }

async function fetchPage(url) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12_000);
    try {
      const res = await fetch(url, { headers: BROWSER_HEADERS, redirect: "follow", signal: ac.signal });
      if (!res.ok) return null;
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function parseRealId(html) {
  if (!html) return null;
  // primary: the page carries the internal id on an element
  let m = html.match(/data-realid=["'](\d+)["']/i);
  if (m) return m[1];
  // iframe-follow fallback: …/stream/s-2/{realid}/… inside an iframe src
  m = html.match(/(?:videojs\/stream\/s-2\/|\/stream\/s-2\/)(\d+)/i);
  if (m) return m[1];
  return null;
}

/**
 * Resolve megaplay's internal id for one episode+audio.
 * MAL route first (better mapping), AniList route as fallback.
 * @returns {Promise<{realid: string|null, malId: number|null}>}
 */
async function resolveRealId(anilistId, epNum, audio) {
  const ep = Number(epNum) || 1;
  const malId = await anilistToMal(Number(anilistId));

  const attempts = [];
  if (malId) attempts.push({ route: "mal", id: malId });
  attempts.push({ route: "ani", id: Number(anilistId) });

  for (const a of attempts) {
    const key = `${a.route}:${a.id}:${ep}:${audio}`;
    const hit = realidCache.get(key);
    if (hit && hit.expires > Date.now()) return { realid: hit.realid, malId };

    const html = await fetchPage(`${MEGAPLAY}/stream/${a.route}/${a.id}/${ep}/${audio}`);
    const realid = parseRealId(html);
    if (realid) {
      realidCache.set(key, { realid, expires: Date.now() + CACHE_TTL });
      return { realid, malId: a.route === "mal" ? a.id : malId };
    }
  }
  return { realid: null, malId };
}

async function handleWatch(anilistId, audio, epNum) {
  // Core only carries sub + dub — coerce hsub → sub.
  const type = audio === "dub" ? "dub" : "sub";

  const { realid, malId } = await resolveRealId(anilistId, epNum, type);

  if (!realid) {
    // No resolution → "Stream Unavailable"
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  return json({
    anilistId: Number(anilistId),
    malId: malId ?? undefined,
    episode: Number(epNum),
    audio,
    isHardSub: false,
    streams: [{
      url: `${MEGAPLAY}/stream/s-2/${realid}/${type}`,
      type: "embed",
      server: `Core-${type}`,
      isActive: true,
    }],
  });
}

// Real per-episode audio availability — a realid resolution that succeeds
// means the audio track exists on megaplay (10-minute cache keeps this
// cheap). Labels hardcoded per the spec:
//   sub → "Japanese", dub → "English"
export async function getAudioOptions(anilistId, epNum) {
  const [sub, dub] = await Promise.all([
    resolveRealId(anilistId, epNum, "sub"),
    resolveRealId(anilistId, epNum, "dub"),
  ]);
  const out = [];
  if (sub.realid) out.push({ code: "sub", label: "Japanese" });
  if (dub.realid) out.push({ code: "dub", label: "English" });
  return out;
}

export default {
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
      const m = url.pathname.match(/^\/watch\/core\/(\d+)\/(sub|dub|hsub)\/core-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
