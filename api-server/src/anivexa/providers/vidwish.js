// VidWish provider (pop id "vw") — the HINDI dub server.
//
// VidWish (vidwish.live) is the megaplay-family host that carries the HINDI
// audio catalog: the same episode/realid resolves to a DIFFERENT file id on
// VidWish than on megaplay's own English-dub player, i.e. its "dub" track
// is the Hindi dub (this is also the backend AniKoto — a Hindi anime site —
// bridges to). Its sub track is the regular Japanese-with-subs stream.
//
// ARCHITECTURE (user spec — "no ads, no proxy, zero server load"):
//   - Read the `vw` entry from the shared /pop response (10-min cache).
//     /pop's built-in audio checker only lists tracks that ACTUALLY exist,
//     so `urls.dub` present == Hindi dub available for this episode.
//   - The entry's URL is the pop wrapper page; we fetch it server-side once
//     (cached), regex out the real iframe src (vidwish.live/stream/s-2/…).
//   - ⚠ vidwish.live's own player pages are BROKEN (their /lib/* assets
//     404 on vidwish.live and nginx 404s the page without a Referer — that
//     was the "white line" bug). BUT the underlying files live in the shared
//     megaplay family database, and megaplay.buzz serves a FILE-ID player at
//     /stream/s-3/{fileId}/{type} with all libs intact. So we fetch the
//     vidwish page once server-side (with a Referer so it serves), extract
//     its data-id (file id), and hand the s-3 megaplay URL to the stream
//     handler — which routes it through our /anichi.to relay like every
//     other megaplay-family embed. The relay's URL contains "anichi.to",
//     which is on megaplay's FREE-domain list, so the player loads ZERO ad
//     scripts; and because the player page itself is on megaplay.buzz, its
//     m3u8/segment XHRs carry a megaplay.buzz Referer — the CDN WAF only
//     accepts those (direct playback from our own origin gets 403).
//   - The browser talks to megaplay's CDNs DIRECTLY via the player iframe —
//     our server never proxies a single video byte. The only server-side
//     fetches are two small HTML/metadata pages (cached 10 min).
//
// AUDIO CODES:
//   "sub" → VidWish sub (Japanese audio + subs)
//   "hin" → VidWish dub (HINDI dub) — dedicated code so the UI can label it
//           honestly and so "English dub" requests never silently play Hindi.
//   "dub" → REJECTED (empty streams). VidWish's dub is Hindi, not English —
//           a plain "dub" request on this server is a mismatch; the stream
//           handler's same-provider fallback then serves "sub" with an
//           audioFallback notice instead of lying about the language.

import { json } from "../core/new-provider-utils.js";
import { getPopEntry, extractPopEmbed } from "../core/pop-fetcher.js";

const POP_PROVIDER_ID = "vw";

// vidwish.live nginx 404s page requests that carry no Referer — always send
// one (any value passes; this is the same spoof AniKoto's backend uses).
const SPOOF_REF = "https://anikototv.to/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// vidwish player URL → megaplay s-3 file-id player URL (10 min / 1 min error)
const S3_CACHE = new Map(); // vidwishUrl → { url, expires }
const S3_TTL_OK = 10 * 60_000;
const S3_TTL_ERR = 60_000;

/**
 * Translate a vidwish.live player URL into megaplay's s-3 file-id player URL.
 *
 * vidwish.live/stream/s-2/{realid}/{sub|dub}
 *   → fetch page (Referer required) → data-id = {fileId}
 *   → megaplay.buzz/stream/s-3/{fileId}/{sub|dub}
 *
 * Returns null on any failure (caller then reports no streams — the frontend
 * falls back to another server; serving the raw vidwish URL would just show
 * the broken-player "white line" again).
 */
async function resolveMegaplayS3(vidwishUrl) {
  const now = Date.now();
  const hit = S3_CACHE.get(vidwishUrl);
  if (hit && now < hit.expires) return hit.url;

  let url = null;
  try {
    const res = await fetch(vidwishUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        referer: SPOOF_REF,
      },
    });
    if (res.ok) {
      const html = await res.text();
      // The player div carries the FILE id in data-id (data-realid is the
      // episode id, data-mediaid the series id — neither is what s-3 wants).
      const div = html.match(/<div[^>]*id="megaplay-player"[^>]*>/)?.[0] ?? "";
      const fileId = div.match(/\bdata-id="(\d+)"/)?.[1] ?? null;
      if (fileId) {
        const type = vidwishUrl.split("/").pop() ?? ""; // "sub" | "dub"
        if (type === "sub" || type === "dub") {
          // Hourly cache-buster (same pattern megaplay's own JS uses): keeps
          // browser/CF caches effective within the hour but self-heals if a
          // cached page copy ever gets poisoned by an interrupted load.
          const cb = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, "");
          url = `https://megaplay.buzz/stream/s-3/${fileId}/${type}?cb=${cb}`;
        }
      }
    }
  } catch {
    url = null;
  }
  S3_CACHE.set(vidwishUrl, {
    url,
    expires: now + (url ? S3_TTL_OK : S3_TTL_ERR),
  });
  return url;
}

async function handleWatch(anilistId, audio, epNum) {
  // Map the API-level audio code onto VidWish's own track keys.
  const type = audio === "hin" ? "dub" : audio === "sub" ? "sub" : null;

  if (!type) {
    // "dub" (English) or anything else — VidWish has no English dub.
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  const entry = await getPopEntry(anilistId, epNum, POP_PROVIDER_ID);
  const wrapperUrl = entry?.urls?.[type] ?? null;

  // /pop didn't list this track → it doesn't exist for this episode.
  if (!wrapperUrl) {
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  // Resolve the real player URL behind the pop wrapper (server-side,
  // cached — a metadata fetch, never video bytes).
  const embedUrl = await extractPopEmbed(wrapperUrl);
  if (!embedUrl) {
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  // vidwish.live's player pages are broken (404 /lib assets) — translate
  // to megaplay's s-3 file-id player, which carries the same Hindi files
  // with a fully working player + CDN-referer-compatible origin.
  const streamUrl = vidwishHost(embedUrl)
    ? await resolveMegaplayS3(embedUrl)
    : embedUrl;
  if (!streamUrl) {
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  return json({
    anilistId: Number(anilistId),
    episode: Number(epNum),
    audio,
    languageName: audio === "hin" ? "Hindi" : "Japanese",
    streams: [{
      url: streamUrl,
      type: "embed",
      server: `VidWish-${type}`,
      isActive: true,
    }],
  });
}

function vidwishHost(url) {
  try {
    return /(^|\.)vidwish\.live$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// Real per-episode availability — reads /pop's `vw` entry (its checker only
// lists tracks that exist). Hindi ("hin") is reported ONLY when VidWish's
// dub track exists for the episode — this is what drives the UI rule
// "show the Hindi server only when a Hindi dub is available".
export async function getAudioOptions(anilistId, epNum) {
  const entry = await getPopEntry(anilistId, epNum, POP_PROVIDER_ID);
  if (!entry?.urls) return [];
  const out = [];
  if (entry.urls.sub) out.push({ code: "sub", label: "Japanese" });
  if (entry.urls.dub) out.push({ code: "hin", label: "Hindi" });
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
      const m = url.pathname.match(/^\/watch\/vw\/(\d+)\/(sub|hin|dub)\/vw-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
