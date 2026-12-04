// ─────────────────────────────────────────────────────────────────────────────
// Koto provider — the KOTO VERSION's only stream source.
// @ts-nocheck
//
// All five legacy providers were replaced by this one module: every stream
// served by this app now comes from KotoPlay's OWN server list
// (kotoplay.to/data/servers) — megaplay.buzz/stream/s-2/{s_id}/{sub|dub}
// embed pages (the Vidstream-family player kotoplay.to itself embeds).
//
// The stream handler registers THREE provider entries backed by this module,
// one per KotoPlay server name:
//   core      (Kiwi)  → "Vidstream-2"  — kotoplay's own default player
//   hd        (Lime)  → "HD-1"         → ?s=tcdn CDN mirror
//   vidstream (Plum)  → "HD-2"         → ?s=bcdn CDN mirror
//
// Resolution flow (server-side):
//   1. anilistId → kotoplay slug (koto-client's exact ani_id/mal_id mapping)
//   2. /data/anime?slug=… → chapters[] → the requested episode's chapter
//   3. /data/servers?chapter=… → the named server's embed link
//      (fallback: any server entry for the audio, then the megaplay s-2 link
//      built straight from the chapter's own s_id — the exact URL kotoplay's
//      own watch page builds when its server API has no entry)
//   4. The stream handler wraps the embed link in our /koto.to relay so the
//      megaplay CDN sees a whitelisted-domain referrer and skips ads.
//
// Per-episode audio availability comes from the chapter's is_sub/is_dub
// flags — no probing round-trips at all.
// ─────────────────────────────────────────────────────────────────────────────

import { json } from "../core/new-provider-utils.js";
import { resolveKotoByAnilistId, kotoServers } from "../koto/koto-client.js";

const MEGAPLAY = "https://megaplay.buzz";

// KotoPlay server name → megaplay CDN query (mirrors kotoplay's own
// embedUrl builder: HD-1 → ?s=tcdn, HD-2 → ?s=bcdn, plain otherwise).
const SERVER_QS = {
  "HD-1": "?s=tcdn",
  "HD-2": "?s=bcdn",
};

async function handleWatch(anilistId, audio, epNum, serverName) {
  const type = audio === "dub" ? "dub" : "sub"; // sub | dub (hsub → sub)
  const ep = Number(epNum) || 1;

  const resolved = await resolveKotoByAnilistId(anilistId).catch(() => null);
  const record = resolved?.anime;
  if (!record) {
    return json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });
  }

  const chapter = (record.chapters ?? []).find(
    (c) => Number(c.chapter_number) === ep,
  );
  if (!chapter) {
    return json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });
  }

  // Requested audio not on this episode → empty list. The stream handler's
  // same-provider other-language fallback re-enters with the other audio.
  if (Number(chapter[`is_${type}`]) !== 1) {
    return json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });
  }

  // KotoPlay's own server list for this chapter (megaplay embed links).
  let link = null;
  try {
    const srv = await kotoServers(chapter.id);
    const list = srv?.servers?.[type] ?? [];
    link =
      (list.find((s) => s.name === serverName)?.link ?? null) ||
      (list[0]?.link ?? null);
  } catch {
    link = null;
  }

  // Fallback: build the megaplay s-2 link from the chapter's own s_id —
  // exactly what kotoplay.to's watch page does client-side.
  if (!link && chapter.s_id) {
    link = `${MEGAPLAY}/stream/s-2/${chapter.s_id}/${type}${SERVER_QS[serverName] ?? ""}`;
  }

  if (!link) {
    return json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });
  }

  return json({
    anilistId: Number(anilistId),
    malId: record.mal_id ? Number(record.mal_id) : undefined,
    episode: ep,
    audio,
    isHardSub: false,
    languageName: type === "dub" ? "English" : "Japanese",
    thumbnail: record.poster ?? null,
    streams: [{
      url: link,
      type: "embed",
      server: serverName,
      isActive: true,
    }],
  });
}

/** Per-episode audio availability — straight from the chapter flags. */
export async function getAudioOptions(anilistId, epNum) {
  try {
    const resolved = await resolveKotoByAnilistId(anilistId);
    const record = resolved?.anime;
    const chapter = (record?.chapters ?? []).find(
      (c) => Number(c.chapter_number) === Number(epNum),
    );
    const out = [];
    if (chapter && Number(chapter.is_sub) === 1) out.push({ code: "sub", label: "Japanese" });
    if (chapter && Number(chapter.is_dub) === 1) out.push({ code: "dub", label: "English" });
    return out;
  } catch {
    return [];
  }
}

/**
 * Build a provider fetch handler bound to one KotoPlay server name.
 * The stream handler invokes it as /watch/<name>/<anilistId>/<lang>/<name>-<ep>.
 */
export function makeHandler(serverName) {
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
          /^\/watch\/[a-z0-9_-]+\/(\d+)\/(sub|dub|hsub)\/[a-z0-9_-]+-(\d+)\/?$/,
        );
        if (m) return await handleWatch(m[1], m[2], m[3], serverName);
        return json({ error: "Not found" }, 404);
      } catch (err) {
        return json({ error: err.message, stack: err.stack }, 500);
      }
    },
  };
}
