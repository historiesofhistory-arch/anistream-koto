// HD Megaplay provider (pop id "hd") — megaplay's HD-1 player mirror.
//
// Same megaplay ecosystem as Core/VidStream but a different player variant
// (megaplay.buzz/stream/s-5/{realid}/{audio} instead of s-2) — a genuinely
// separate server endpoint with its own mirrors, useful when the primary
// players are busy or geo-throttled. Sub = Japanese, dub = English (the
// regular megaplay audio catalog, NOT the Hindi one — that's VidWish).
//
// ARCHITECTURE — identical to the VidWish provider:
//   - Read the `hd` entry from the shared /pop response (10-min cache);
//     /pop's audio checker gates sub/dub on real availability.
//   - Resolve the real iframe src behind the pop wrapper server-side
//     (cached metadata fetch — zero video bytes proxied).
//   - The stream handler routes the embed through our /anichi.to relay,
//     whose URL is on megaplay's FREE-domain list → ZERO ad scripts.

import { json } from "../core/new-provider-utils.js";
import { getPopEntry, extractPopEmbed } from "../core/pop-fetcher.js";

const POP_PROVIDER_ID = "hd";

async function handleWatch(anilistId, audio, epNum) {
  // HD mirror carries the regular sub/dub pair — coerce anything else.
  const type = audio === "dub" ? "dub" : "sub";

  const entry = await getPopEntry(anilistId, epNum, POP_PROVIDER_ID);
  const wrapperUrl = entry?.urls?.[type] ?? null;

  if (!wrapperUrl) {
    return json({
      anilistId: Number(anilistId),
      episode: Number(epNum),
      audio,
      streams: [],
    });
  }

  const embedUrl = await extractPopEmbed(wrapperUrl);
  if (!embedUrl) {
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
    languageName: type === "dub" ? "English" : "Japanese",
    streams: [{
      url: embedUrl,
      type: "embed",
      server: `HDMega-${type}`,
      isActive: true,
    }],
  });
}

// Real per-episode availability — reads /pop's `hd` entry.
export async function getAudioOptions(anilistId, epNum) {
  const entry = await getPopEntry(anilistId, epNum, POP_PROVIDER_ID);
  if (!entry?.urls) return [];
  const out = [];
  if (entry.urls.sub) out.push({ code: "sub", label: "Japanese" });
  if (entry.urls.dub) out.push({ code: "dub", label: "English" });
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
      const m = url.pathname.match(/^\/watch\/hd\/(\d+)\/(sub|dub|hin)\/hd-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
