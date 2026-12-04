// AnimeSalt provider — animesalt.cz ("Salt").
//
// User-requested source (2026-10-09): "use the above link … it actually has
// same CDN and more content". animesalt.cz is a fresh aniwatch/animixplay-
// style catalog (NOT the old WordPress animesalt.ro) with a very large
// sub/dub library. Its servers all resolve to Megaplay s-2 embeds — the SAME
// player family as the Kiwi server — but with its own, often broader
// catalog, plus an hsub (hardsub) variant.
//
// RESOLUTION CHAIN (all server-side, ZERO browser, ZERO video bytes):
//   1. SEARCH    AniList metadata → /filter?keyword={title} → candidates
//                (internal data-tip id, slug, format, ep count)
//   2. VERIFY    MAL-ID reverse check — the episode list's data-mal must
//                equal AniList's media.idMal (kills false-positive titles;
//                animesalt search returns loose matches, same trap the old
//                Ranma 1/2 bug came from)
//   3. EPISODES  /ajax/episode/list/{id} → anchors carry data-num,
//                data-sub/data-dub flags + the data-ids server blob.
//                The ?vrf= token the site's JS computes is NOT validated
//                server-side (verified live) — omitted entirely.
//   4. SERVERS   /ajax/server/list/?servers={data-ids} → sections
//                data-type=sub|dub|hsub, each with server anchors.
//   5. DECRYPT   /ajax/server?get={data-link-id} → { result: { url } } —
//                the decrypted Megaplay s-2 URL. This is the "string" the
//                user asked for, straight from the website, no embed-URL
//                guessing.
//
// The s-2 URL is an embed → routed through our /anichi.to relay by
// stream-handler (megaplay.buzz is in its allowed-host list) so the
// whitelisted-referrer ad-skip applies.
//
// AUDIO: sub → Japanese, dub → English, hsub → hardsubbed English.
// (Live-verified via ASR: animesalt's own dub tracks are English — the
// Hindi server remains Lime/AnimeDekho ravok.)
//
// NOTE: no TMDB/Fribb/AniBridge mapping here — animesalt is title+MAL
// keyed, which is exactly the simplification the user asked for
// ("no need for the things — find the string").

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { json } from "../core/new-provider-utils.js";
import { getMedia } from "../core/anilist.js";
import { IMP_BIN } from "../core/imp-bin.js";

const execFileAsync = promisify(execFile);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const SALT = "https://animesalt.cz";

// Search results: 24 h. Episode list: 30 min. Decrypted s-2 URL: 30 min
// (Megaplay file ids are stable, the URL itself is a plain embed path).
const SEARCH_TTL = 24 * 60 * 60_000;
const EPISODE_TTL = 30 * 60_000;
const STREAM_TTL = 30 * 60_000;
const TTL_ERR = 5 * 60_000;

const searchCache = new Map();   // normTitle → { list, expires }
const episodeCache = new Map();  // animeId  → { list, expires }
const streamCache = new Map();   // anilistId:ep:audio → { resolved, expires }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── low-level fetch (curl-impersonate: animesalt.cz is Cloudflare-fronted) ──

async function saltGet(url, referer) {
  const MARK = "\n__SALT__";
  const args = [
    "--silent", "--show-error", "--max-time", "20",
    "-w", `${MARK}%{http_code}`,
    "-A", UA,
    "-H", "Accept: text/html,application/json,*/*",
    "-H", "X-Requested-With: XMLHttpRequest",
  ];
  if (referer) args.push("-H", `Referer: ${referer}`);
  args.push(url);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { stdout } = await execFileAsync(IMP_BIN, args, { timeout: 25_000, maxBuffer: 20 * 1024 * 1024 });
      const marker = stdout.lastIndexOf(MARK);
      const text = marker >= 0 ? stdout.slice(0, marker) : stdout;
      const status = marker >= 0 ? Number(stdout.slice(marker + MARK.length).trim()) || 0 : 0;
      if (status >= 200 && status < 300) return { ok: true, status, text };
      if (status === 404) return { ok: false, status, text: "" };
    } catch (e) { /* retry */ }
    await sleep(300 + attempt * 400);
  }
  return { ok: false, status: 0, text: "" };
}

// ── html helpers ────────────────────────────────────────────────────────────

function decodeHtml(v) {
  return String(v || "")
    .replace(/&amp;/g, "&")
    .replace(/&#039;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function normalise(v) {
  return decodeHtml(v).toLowerCase()
    .replace(/[''`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseAttrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z][\w-]*)="([^"]*)"/g)) out[m[1]] = decodeHtml(m[2]);
  return out;
}

// ── 1. search ───────────────────────────────────────────────────────────────

function parseSearchResults(html) {
  const list = [];
  const blocks = html.split(/<div class="item\b/i).slice(1);
  for (const b of blocks) {
    const tip = b.match(/data-tip="(\d+)"/);
    const href = b.match(/href="https:\/\/animesalt\.cz\/watch\/([^/"?]+)(?:\/ep-(\d+))?"/i);
    const title = b.match(/class="name d-title"[^>]*data-jp="([^"]*)"[^>]*>\s*([^<]+)</i);
    if (!tip || !href || !title) continue;
    const jp = decodeHtml(title[1]);
    const type = (b.match(/<div class="type[^"]*">\s*([A-Za-z -]+?)\s*</i) || [])[1] || "";
    const total = (b.match(/ep-status total[^>]*>\s*<span>\s*(\d+)/i) || [])[1];
    list.push({
      id: tip[1],
      slug: href[1],
      title: decodeHtml(title[2]),
      japaneseTitle: jp,
      format: decodeHtml(type),
      episodeCount: Number(total || 0),
    });
  }
  return list;
}

async function searchSalt(query) {
  const key = normalise(query);
  const hit = searchCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.list;
  const r = await saltGet(`${SALT}/filter?keyword=${encodeURIComponent(query)}`, `${SALT}/`);
  const list = r.ok ? parseSearchResults(r.text) : [];
  searchCache.set(key, { list, expires: Date.now() + (list.length ? SEARCH_TTL : TTL_ERR) });
  return list;
}

// ── 2. episodes (+ MAL reverse verification data) ───────────────────────────

async function fetchEpisodes(candidate) {
  const hit = episodeCache.get(candidate.id);
  if (hit && hit.expires > Date.now()) return hit.list;
  const r = await saltGet(
    `${SALT}/ajax/episode/list/${candidate.id}`,
    `${SALT}/watch/${candidate.slug}/ep-1`,
  );
  let episodes = [];
  if (r.ok) {
    try {
      const html = JSON.parse(r.text).result || "";
      for (const m of html.matchAll(/<a\b([^>]*)>/gi)) {
        const attrs = parseAttrs(m[1]);
        if (!attrs["data-id"] || !attrs["data-num"]) continue;
        const rawNum = Number(attrs["data-num"]);
        if (!Number.isFinite(rawNum)) continue;
        episodes.push({
          id: attrs["data-id"],
          number: rawNum === 0 ? 1 : rawNum, // movies/specials: single ep-0 entry
          malId: attrs["data-mal"] ? Number(attrs["data-mal"]) : null,
          sub: attrs["data-sub"] === "1",
          dub: attrs["data-dub"] === "1",
          ids: attrs["data-ids"] || "",
        });
      }
    } catch { /* fallthrough */ }
  }
  episodeCache.set(candidate.id, { list: episodes, expires: Date.now() + (episodes.length ? EPISODE_TTL : TTL_ERR) });
  return episodes;
}

// ── candidate resolution: title score → MAL confirm ─────────────────────────

function bigramScore(a, b) {
  const l = normalise(a), r = normalise(b);
  if (l === r) return 1;
  if (!l || !r) return 0;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ag = grams(l), bg = grams(r);
  let shared = 0, at = 0, bt = 0;
  for (const c of ag.values()) at += c;
  for (const c of bg.values()) bt += c;
  for (const [g, c] of ag) shared += Math.min(c, bg.get(g) || 0);
  return (2 * shared) / (at + bt);
}

function formatMatches(media, c) {
  const f = normalise(c.format);
  if (!f) return true; // unknown on the card → don't hard-reject
  if (media.format === "MOVIE") return f === "movie";
  if (media.format === "SPECIAL") return f === "special" || f === "ona";
  if (media.format === "ONA") return f === "ona" || f === "tv";
  if (media.format === "TV_SHORT") return f === "tv" || f === "ona";
  return f === "tv" || f === "ona";
}

async function resolveCandidate(media) {
  const variants = [
    media.title?.english, media.title?.romaji,
    ...(media.synonyms || []),
  ].filter(Boolean);

  const queries = [...new Set(variants.map((v) => v.trim()).filter(Boolean))];
  const batches = await Promise.all(queries.slice(0, 4).map(searchSalt));
  const byId = new Map();
  for (const batch of batches) for (const c of batch) if (!byId.has(c.id)) byId.set(c.id, c);

  const ranked = [...byId.values()]
    .filter((c) => formatMatches(media, c))
    .map((c) => ({
      ...c,
      score: Math.max(
        0,
        ...variants.map((t) => Math.max(bigramScore(t, c.title), bigramScore(t, c.japaneseTitle))),
      ),
    }))
    .sort((a, b) => b.score - a.score);

  // MAL-ID reverse verification — hard confirmation. AniList's idMal is the
  // same MAL id animesalt stamps on every episode anchor (data-mal).
  if (media.idMal) {
    for (const c of ranked.slice(0, 6)) {
      const eps = await fetchEpisodes(c);
      if (eps.length && eps[0].malId === media.idMal) return c;
    }
    return null; // had a MAL id to check against and none matched → no guesswork
  }
  // no MAL id → require a very strong title match
  return ranked[0] && ranked[0].score >= 0.95 ? ranked[0] : null;
}

// ── 3/4/5. servers + decrypt ────────────────────────────────────────────────

// Server preference: HD-1 (tcdn) → HD-2 (bcdn) → Vidstream-2 — same order
// the site's own UI presents them in; all decrypt to the same file id.
const SERVER_PREFERENCE = ["hd-1", "hd-2", "vidstream-2"];

async function resolveServerUrl(candidate, episode, wantedType) {
  if (!episode.ids) return null;
  const r = await saltGet(
    `${SALT}/ajax/server/list/?servers=${encodeURIComponent(episode.ids)}`,
    `${SALT}/watch/${candidate.slug}/ep-${episode.number}`,
  );
  if (!r.ok) return null;
  let sections = {};
  try {
    const html = JSON.parse(r.text).result || "";
    for (const sec of html.matchAll(/<div class="type[^"]*" data-type="(\w+)"[\s\S]*?(?=<div class="type|$)/g)) {
      const type = sec[1].toLowerCase();
      const servers = [];
      for (const srv of sec[0].matchAll(/<a class="server"([^>]*)>\s*<div><span>([^<]+)<\/span>/g)) {
        servers.push({
          name: decodeHtml(srv[2]).toLowerCase(),
          link: parseAttrs(srv[1])["data-link-id"] || "",
        });
      }
      sections[type] = servers;
    }
  } catch { return null; }

  const wanted = sections[wantedType] || [];
  if (!wanted.length) return null;

  const pick =
    wanted.find((s) => SERVER_PREFERENCE.includes(s.name) && s.link) ||
    wanted.find((s) => s.link);
  if (!pick) return null;

  // decrypt: /ajax/server?get={link} → result.url = megaplay s-2 embed
  const d = await saltGet(
    `${SALT}/ajax/server?get=${encodeURIComponent(pick.link)}`,
    `${SALT}/watch/${candidate.slug}/ep-${episode.number}`,
  );
  if (!d.ok) return null;
  try {
    const url = JSON.parse(d.text)?.result?.url;
    if (url && /^https?:\/\/[^/]*megaplay/i.test(url)) return url;
  } catch { /* not json */ }
  return null;
}

// ── episode resolution (cached) ─────────────────────────────────────────────

async function resolveEpisode(anilistId, epNum, wantedType) {
  const key = `${anilistId}:${epNum}:${wantedType}`;
  const hit = streamCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.resolved;
  const resolved = (async () => {
    try {
      const media = await getMedia(anilistId);
      if (!media) return null;
      const candidate = await resolveCandidate(media);
      if (!candidate) return null;
      const episodes = await fetchEpisodes(candidate);
      // absolute-numbered catalog: ep N = anchor data-num N
      const episode = episodes.find((e) => e.number === Number(epNum)) ||
        (Number(epNum) === 1 && episodes.length === 1 ? episodes[0] : null);
      if (!episode) return null;
      const url = await resolveServerUrl(candidate, episode, wantedType);
      if (!url) return null;
      return { url, slug: candidate.slug, title: candidate.title };
    } catch {
      return null;
    }
  })();
  streamCache.set(key, { resolved: await resolved, expires: Date.now() + STREAM_TTL });
  return streamCache.get(key).resolved;
}

// ── provider API (stream-handler contract) ─────────────────────────────────

async function handleWatch(anilistId, audio, epNum) {
  // audio: sub | dub | hsub (hardsub). Anything else → empty streams.
  const type =
    audio === "sub" ? "sub" :
    audio === "dub" ? "dub" :
    audio === "hsub" ? "hsub" : null;

  const base = { anilistId: Number(anilistId), episode: Number(epNum), audio };

  if (!type) return json({ ...base, streams: [] });

  const resolved = await resolveEpisode(anilistId, epNum, type);
  if (!resolved) return json({ ...base, streams: [] });

  return json({
    ...base,
    languageName: audio === "sub" ? "Japanese" : "English",
    isHardSub: audio === "hsub",
    streams: [{
      url: resolved.url,
      type: "embed",
      server: `AnimeSalt-${audio}`,
      isActive: true,
    }],
  });
}

// Real per-episode audio list from the episode flags + live server sections.
export async function getAudioOptions(anilistId, epNum) {
  try {
    const media = await getMedia(anilistId);
    if (!media) return [];
    const candidate = await resolveCandidate(media);
    if (!candidate) return [];
    const episodes = await fetchEpisodes(candidate);
    const episode = episodes.find((e) => e.number === Number(epNum)) ||
      (Number(epNum) === 1 && episodes.length === 1 ? episodes[0] : null);
    if (!episode) return [];
    const out = [];
    if (episode.sub) out.push({ code: "sub", label: "Japanese" });
    if (episode.dub) out.push({ code: "dub", label: "English" });
    if (out.length) return out;
    // flags missing → probe the server list once
    const url = await resolveServerUrl(candidate, episode, "sub");
    return url ? [{ code: "sub", label: "Japanese" }] : [];
  } catch {
    return [];
  }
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
      const m = url.pathname.match(/^\/watch\/salt\/(\d+)\/(sub|dub|hsub)\/salt-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
