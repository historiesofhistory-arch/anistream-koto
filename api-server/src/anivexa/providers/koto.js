// ─────────────────────────────────────────────────────────────────────────────
// Koto provider — the KOTO VERSION's DEFAULT stream source (the Kiwi server).
// @ts-nocheck
//
// Kiwi is KotoPlay's OWN official player: this module resolves the anime on
// kotoplay.to and returns the embed link the site's own watch page uses —
// megaplay.buzz/stream/s-2/{s_id}/{sub|dub} Vidstream-family player pages,
// preferred under KotoPlay's own server names ("HD-2" → ?s=bcdn, "HD-1" →
// ?s=tcdn, "Vidstream-2" → plain).
//
// ── THE PLAYER IS LITERALLY DIFFERENT (user-verified 2026-12-04) ────────────
// KotoPlay's watch page does NOT embed the bare /stream/s-2/… link its
// /data/servers API returns — its embedUrl builder appends the anitube
// player-bridge params before putting it in the iframe:
//
//     …/stream/s-2/{s_id}/{lang}?anitube=true&atpv=51        (Vidstream-2)
//     …/stream/s-2/{s_id}/{lang}?s=bcdn&anitube=true&atpv=51 (HD-2)
//
// (decoded from kotoplay's own client chunk: split off the #fragment, append
// "?" or "&" as appropriate + "anitube=true&atpv=51", re-attach the fragment.)
// The bare link loads megaplay's generic error page; the anitube-wrapped one
// is the real player. EVERY embed link we return is wrapped the same way.
// (AniKoto's Plum server is a separate provider — providers/anikoto.js;
//  Lime's Hindi server is providers/animedekho.js.)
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

// Server preference on the Kiwi tab (user gave BOTH URLs as "the Kiwi
// server": the HD one (?s=bcdn) and the Vidstream one — "stream 2 or HD,
// whichever server is there"). HD-2 first, Vidstream-2 fallback, then any
// server entry the chapter's server list actually carries.
const SERVER_PREFERENCE = ["HD-2", "Vidstream-2"];

/**
 * KotoPlay's own anitube wrap (client chunk pt()): append
 * "anitube=true&atpv=51" to a URL, "?" vs "&" aware, #fragment kept last.
 */
function anitubeWrap(url) {
  try {
    const hashAt = url.indexOf("#");
    const frag = hashAt < 0 ? "" : url.slice(hashAt);
    const base = hashAt < 0 ? url : url.slice(0, hashAt);
    if (/anitube=true/.test(base)) return url; // already wrapped
    return base + (base.includes("?") ? "&" : "?") + "anitube=true&atpv=51" + frag;
  } catch {
    return url;
  }
}

/** Pick the embed link for one audio from a /data/servers list (HD-2 →
 *  Vidstream-2 → whatever entry the chapter's server list carries). */
function pickServerLink(list) {
  if (list.length === 0) return null;
  for (const p of SERVER_PREFERENCE) {
    const hit = list.find((s) => s.name === p)?.link ?? null;
    if (hit) return hit;
  }
  return list[0]?.link ?? null;
}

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

  // KotoPlay's own server list for this chapter (megaplay embed links —
  // bare, WITHOUT the anitube bridge params, so every picked link gets
  // wrapped below). Preference: HD-2 → Vidstream-2 → any entry.
  let link = null;
  try {
    const srv = await kotoServers(chapter.id);
    const list = srv?.servers?.[type] ?? [];
    link = pickServerLink(list);
  } catch {
    link = null;
  }

  // Fallback: build the megaplay s-2 link from the chapter's own s_id —
  // exactly what kotoplay.to's watch page does client-side. HD-2 form
  // (?s=bcdn) first, then the plain Vidstream form; both anitube-wrapped.
  if (!link && chapter.s_id) {
    const qs = SERVER_QS[serverName] ?? SERVER_QS["HD-2"] ?? "";
    link = `${MEGAPLAY}/stream/s-2/${chapter.s_id}/${type}${qs}`;
  }

  if (!link) {
    return json({ anilistId: Number(anilistId), episode: ep, audio, streams: [] });
  }

  // The Kiwi embed is KotoPlay's anitube player — the link MUST carry the
  // anitube=true&atpv=51 bridge params (bare link → megaplay error page).
  link = anitubeWrap(link);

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
