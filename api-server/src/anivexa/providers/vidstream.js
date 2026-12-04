// VidStream provider — embeds megaplay's own /stream/… page directly (the
// "powering house": the full megaplay player page as the iframe src).
//
// Self-contained: no external embed API. MAL-first (megaplay's library is
// indexed by MAL ids, so the mapping is more accurate than the AniList
// route):
//   sub/dub → https://megaplay.buzz/stream/mal/{malId}/{epNum}/{audio}
//   fallback (no MAL mapping) → /stream/ani/{anilistId}/{epNum}/{audio}
//
// The stream handler wraps the embed in our /anichi.to relay so the CDN
// sees a whitelisted-domain referrer and skips ads.
//
// NO fallback to other providers — if megaplay can't serve this episode,
// return empty streams (UI shows "Stream Unavailable").

import { json } from "../core/new-provider-utils.js";
import { anilistToMal } from "../core/al-to-mal.js";

const MEGAPLAY = "https://megaplay.buzz";

const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  referer: `${MEGAPLAY}/`,
};

const CACHE_TTL = 10 * 60_000; // 10 minutes
const okCache = new Map(); // `${route}:${id}:${ep}:${audio}` → { ok:boolean, expires }

// Lightweight page-OK probe (with the same-site referer megaplay requires)
// used for audio availability checks. Cached 10 minutes.
async function pageOk(route, id, ep, audio) {
  const key = `${route}:${id}:${ep}:${audio}`;
  const hit = okCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.ok;

  let ok = false;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12_000);
    try {
      const res = await fetch(`${MEGAPLAY}/stream/${route}/${id}/${ep}/${audio}`, {
        headers: BROWSER_HEADERS,
        redirect: "follow",
        signal: ac.signal,
      });
      if (res.ok) {
        const html = await res.text();
        // megaplay serves its generic error page (410) with HTTP 200 —
        // detect it by title so "ok" means "actually playable page".
        ok = !/<title>\s*Error\s*-\s*MegaPlay\s*<\/title>/i.test(html);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    ok = false;
  }
  okCache.set(key, { ok, expires: Date.now() + CACHE_TTL });
  return ok;
}

async function handleWatch(anilistId, audio, epNum) {
  // VidStream only carries sub + dub — coerce hsub → sub.
  const type = audio === "dub" ? "dub" : "sub";
  const ep = Number(epNum) || 1;

  // MAL-first (better mapping); AniList route when no MAL mapping exists.
  const malId = await anilistToMal(Number(anilistId));
  const route = malId ? "mal" : "ani";
  const id = malId ?? Number(anilistId);

  const url = `${MEGAPLAY}/stream/${route}/${id}/${ep}/${type}`;

  return json({
    anilistId: Number(anilistId),
    malId: malId ?? undefined,
    episode: ep,
    audio,
    streams: [{
      url,
      type: "embed",
      server: `VidStream-${type}`,
      isActive: true,
    }],
  });
}

// Real per-episode sub/dub availability — probes the megaplay stream page
// (with referer; cached 10 min). Labels hardcoded per the spec:
//   sub → "Japanese", dub → "English"
export async function getAudioOptions(anilistId, epNum) {
  const ep = Number(epNum) || 1;
  const malId = await anilistToMal(Number(anilistId));
  const route = malId ? "mal" : "ani";
  const id = malId ?? Number(anilistId);

  const [subOk, dubOk] = await Promise.all([
    pageOk(route, id, ep, "sub"),
    pageOk(route, id, ep, "dub"),
  ]);

  const out = [];
  if (subOk) out.push({ code: "sub", label: "Japanese" });
  if (dubOk) out.push({ code: "dub", label: "English" });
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
      const m = url.pathname.match(/^\/watch\/vidstream\/(\d+)\/(sub|dub)\/vidstream-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
