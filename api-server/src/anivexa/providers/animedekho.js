// AnimeDekho provider (id "hd", label LIME) — the Hindi-dub ravok.buzz server.
//
// AnimeDekho (animedekho.tv) is a Hindi-dub anime site. Its episodes are
// playable as  https://ravok.buzz/video/{hash}  JWPlayer embeds with up to 11
// audio tracks (hin tam tel ben mal mar kan eng kor jpn — Hindi first). We
// extract that CDN URL server-side and hand it to the browser as an EMBED;
// the stream handler routes it through our /animedekho relay (sandbox +
// referrer-keyword ad-skip — see api-server/src/app.ts). No video bytes are
// ever proxied; the browser talks to ravok.buzz directly inside the iframe.
//
// PIPELINE (all server-side fetches are small HTML/JSON/m3u8 text, cached):
//   1. MAPPING   AniList id → TMDB id + TMDB season + movie flag, via the
//                multi-source resolver (AniBridge episode-level + Fribb +
//                Simkl — see core/anilist-tmdb.js). Season matters: sequels
//                that TMDB treats as a season of the same entry (Solo
//                Leveling S2 = TMDB 127532 s2) MUST resolve to AnimeDekho's
//                S2 bucket, not S1. The resolver also carries the AniList
//                FRANCHISE POSITION (TV-season index from the PREQUEL
//                chain), which overrides stale entry-level seasons and —
//                when the site simply doesn't have that season (Apothecary
//                Diaries S3, no Hindi dub yet) — makes the provider report
//                UNAVAILABLE instead of silently serving Season 1 videos.
//   2. TITLE     AniList GraphQL (cached getMedia) → search titles.
//   3. SERIES    Search animedekho.tv by title → pick the series page whose
//                slug matches → parse its episode buckets {s}x{e} (AnimeDekho
//                buckets mirror TMDB season numbering — Shippuden s2 = 33-53
//                absolute, Solo Leveling s2 = 1-13 relative).
//   4. LOCATE    (season, ep) → AnimeDekho (s,e) embed key, season-aware.
//   5. EMBED     GET /embed/{tmdb}/{s}-{e} → ravok.buzz iframe URL. The embed
//                page TITLE is the ground-truth verification: it carries the
//                show name ("Solo Leveling - S2E1 - …" or "… Episode not
//                found") — candidates whose title doesn't match the requested
//                show are rejected (protects against stale cross-db mappings).
//   6. AUDIO     ravok page → POST /player/index.php?do=getVideo → master
//                m3u8 → #EXT-X-MEDIA AUDIO languages = the REAL per-episode
//                track list (backs the UI audio picker honestly).
//
// AUDIO CODES: "sub" → Japanese, "dub" → English, "hin"/"tam"/"tel"/"ben"/
// "mal"/"mar"/"kan"/"kor" → the ravok track of the same code. Anything else
// is rejected with empty streams (the UI falls back same-server).
//
// CF NOTE: animedekho.tv is Cloudflare-fronted and 403s Node's TLS
// fingerprint — every fetch here goes through the curl-impersonate-chrome
// BARE binary (same recipe the reanime provider proved on Render).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { json } from "../core/new-provider-utils.js";
import { resolveAniListMapping } from "../core/anilist-tmdb.js";
import { getMedia } from "../core/anilist.js";
import { IMP_BIN } from "../core/imp-bin.js";

const execFileAsync = promisify(execFile);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const AD = "https://animedekho.tv";
const TTL_OK = 20 * 60_000;   // resolved episodes: 20 min (embed hashes are
                              // stable ravok /video/{md5} links — the series
                              // page structure only changes on new releases)
const TTL_SERIES = 60 * 60_000; // series structure: 60 min
const TTL_ERR = 2 * 60_000;  // failures: 2 min (self-heal fast)

// ── Cloudflare-safe GET (curl-impersonate-chrome bare binary) ───────────────

async function adw(url, referer) {
  const args = [
    "--silent", "--show-error", "--max-time", "20", "-L",
    "-w", "\n__ADW__%{http_code} %{url_effective}",
    "-A", UA,
    "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "-H", "Accept-Language: en-US,en;q=0.5",
  ];
  if (referer) args.push("-H", `Referer: ${referer}`);
  args.push(url);
  try {
    const { stdout } = await execFileAsync(IMP_BIN, args, { timeout: 25_000, maxBuffer: 20 * 1024 * 1024 });
    const marker = stdout.lastIndexOf("\n__ADW__");
    const text = marker >= 0 ? stdout.slice(0, marker) : stdout;
    const meta = marker >= 0 ? stdout.slice(marker + 8).trim().split(" ") : [];
    return { ok: true, status: Number(meta[0]) || 200, finalUrl: meta[1] || url, text };
  } catch (e) {
    return { ok: false, status: 0, text: "", err: String(e?.message || e) };
  }
}

// ── ravok media GET (m3u8 — needs the full XHR fingerprint) ────────────────
// The signed master.m3u8 checks Referer (= the /video/ page) + Accept, and
// the md5 token from getVideo expires within minutes — fetch it immediately
// after the POST with this exact header set.
//
// 2026-10-09: ravok's nginx added FLAKY RATE-LIMITING on /cdn/hls/* — the
// SAME URL with the SAME headers returns 200,200,403,200,200 across five
// sequential fetches (verified live). A single-shot fetch therefore fails
// roughly a third of the time, which used to nuke the whole provider
// ("master m3u8 fetch failed 403" → empty audio list → 502 → the watch
// page's auto-retry loop → JW 224003 "This video file cannot be played" —
// exactly what the user saw). RETRY with backoff + jitter: a 200 lands
// within 2-3 attempts essentially always. 403/429/5xx are retryable; 404
// (expired md5 token) is not — re-mint via getVideo at the call site.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ravokMediaGetOnce(url, referer) {
  const args = [
    "--silent", "--show-error", "--max-time", "20",
    "-w", "\n__ADW__%{http_code}",
    "-A", UA,
    "-H", `Referer: ${referer}`,
    "-H", "Accept: */*",
    "-H", "Sec-Fetch-Dest: empty",
    "-H", "Sec-Fetch-Mode: cors",
    "-H", "Sec-Fetch-Site: same-origin",
    url,
  ];
  try {
    const { stdout } = await execFileAsync(IMP_BIN, args, { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 });
    const marker = stdout.lastIndexOf("\n__ADW__");
    const text = marker >= 0 ? stdout.slice(0, marker) : stdout;
    const status = marker >= 0 ? Number(stdout.slice(marker + 8).trim()) || 0 : 0;
    return { ok: status === 200, status, text: status === 200 ? text : "" };
  } catch (e) {
    return { ok: false, status: 0, text: "", err: String(e?.message || e) };
  }
}

async function ravokMediaGet(url, referer, attempts = 4) {
  let last = { ok: false, status: 0, text: "" };
  for (let i = 0; i < attempts; i++) {
    last = await ravokMediaGetOnce(url, referer);
    if (last.ok) return last;
    // 404 = the md5 token expired/burned — retrying the SAME url is hopeless
    if (last.status === 404) return last;
    // 403/429/5xx/0 = flaky rate-limit → retry. The 403 is random per
    // request (not cumulative), so the FIRST retry goes out almost
    // immediately (~150 ms — this halves the typical flaky-case latency);
    // only later attempts back off to be gentle on ravok's nginx.
    await sleep(i === 0 ? 150 : 350 + i * 300 + Math.floor(Math.random() * 200));
  }
  return last;
}

// ── ravok POST (getVideo data endpoint — needs XHR-ish headers) ────────────

async function ravokPost(url, referer, form) {
  const args = [
    "--silent", "--show-error", "--max-time", "20",
    "-A", UA,
    "-H", "Referer: " + referer,
    "-H", "Origin: https://ravok.buzz",
    "-H", "Content-Type: application/x-www-form-urlencoded",
    "-H", "X-Requested-With: XMLHttpRequest",
    "-H", "Accept: application/json, text/javascript, */*; q=0.01",
    "--data", form,
    url,
  ];
  try {
    const { stdout } = await execFileAsync(IMP_BIN, args, { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 });
    return { ok: true, text: stdout };
  } catch (e) {
    return { ok: false, text: "", err: String(e?.message || e) };
  }
}

// ── small caches ────────────────────────────────────────────────────────────

const seriesCache = new Map();  // anilistId → { data | null, expires }
const epCache = new Map();      // anilistId:ep → { data | null, expires }

function cacheGet(map, key) {
  const hit = map.get(key);
  if (hit && Date.now() < hit.expires) return hit.data;
  return undefined; // undefined = not cached; null = cached-negative
}
function cacheSet(map, key, data, ttl) {
  map.set(key, { data, expires: Date.now() + (data ? ttl.ok : ttl.err) });
}

// ── helpers ─────────────────────────────────────────────────────────────────

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

function decodeEntities(s) {
  return String(s || "")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(num(d)));
}

function slugify(title) {
  return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function normTitle(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Core-title extraction: "Solo Leveling Season 2: Arise from the Shadow" →
 *  "solo leveling" (drop season/part/ordinal tokens + everything after). */
function coreTitle(title) {
  const t = String(title || "").toLowerCase()
    .replace(/[:(].*$/, "") // subtitles after : or (
    .replace(/\b(season|series|part|cour|final|part)\s*\d+\b/g, " ")
    .replace(/\b\d+(st|nd|rd|th)\s+(season|part)\b/g, " ")
    .replace(/\b(ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii)\b/g, " ") // romans (conservative)
    .replace(/\b(tv|anime|theAnimation|hindi|dub|sub)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return t;
}

const CDN_HOSTS = ["ravok.buzz", "as-cdn26.top", "as-cdn21.top", "as-cdn28.top"];

function extractCdnUrl(html) {
  for (const m of String(html || "").matchAll(/<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    try {
      const u = new URL(m[1]);
      if (CDN_HOSTS.includes(u.hostname)) return m[1];
    } catch { /* ignore malformed */ }
  }
  return null;
}

function parseSeriesPage(html) {
  const h1 = html.match(/<h1[^>]*>([^<]+)/i)?.[1]?.trim() ?? null;
  const epiMap = new Map();
  for (const m of String(html || "").matchAll(/\/epi\/([^"\/]+)\//g)) {
    const slug = m[1];
    const em = slug.match(/(\d+)x(\d+)$/);
    if (!em) continue;
    epiMap.set(slug, { s: num(em[1]), e: num(em[2]) });
  }
  const episodes = [...epiMap.values()].sort((a, b) => a.s - b.s || a.e - b.e);
  const buckets = new Map();
  for (const ep of episodes) {
    const b = buckets.get(ep.s);
    if (!b) buckets.set(ep.s, { s: ep.s, min: ep.e, max: ep.e, count: 1 });
    else { b.min = Math.min(b.min, ep.e); b.max = Math.max(b.max, ep.e); b.count++; }
  }
  return { h1, episodes, buckets: [...buckets.values()].sort((a, b) => a.s - b.s) };
}

// ── AniList titles (cached helper from core) ───────────────────────────────

async function getTitles(anilistId) {
  try {
    const media = await getMedia(anilistId);
    if (!media?.title) return [];
    const t = media.title;
    const out = [t.english, t.romaji, t.native, ...(media.synonyms || [])]
      .filter(Boolean).map(String);
    return [...new Set(out)];
  } catch {
    return [];
  }
}

// ── series resolution (search + parse + verify) ────────────────────────────

async function searchSite(q) {
  const r = await adw(`${AD}/?s=${encodeURIComponent(q)}`);
  if (!r.ok) return [];
  const seen = new Set();
  const out = [];
  for (const m of String(r.text || "").matchAll(
    /href="(https:\/\/animedekho\.(?:tv|app)\/(series-hindi|movie-hindi)\/([^"\/]+)\/)"/g,
  )) {
    const key = m[2] + "/" + m[3];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: m[2], slug: m[3], url: m[1] });
  }
  return out;
}

/** Does the series page h1 name the show we asked for? (search-safety) */
function seriesTitleMatches(h1, titles) {
  if (!h1) return false;
  const have = normTitle(h1);
  if (!have) return false;
  for (const t of titles) {
    const c = normTitle(coreTitle(t));
    const f = normTitle(t);
    if (c && (have === c || have.startsWith(c) || c.startsWith(have && c.slice(0, have.length) || "") || c.includes(have) || have.includes(c))) return true;
    if (f && (have === f || f.includes(have) || have.includes(f))) return true;
  }
  return false;
}

/** Find the AnimeDekho series page for an AniList entry (cached). */
async function resolveSeries(anilistId, titles, isMovieHint) {
  const key = Number(anilistId);
  const cached = cacheGet(seriesCache, key);
  if (cached !== undefined) return cached;

  const result = await (async () => {
    // Query strategy (live-verified): animedekho.tv uses WordPress-style
    // AND search — every word must appear in the post title. Empty-result
    // pages then render RANDOM popular series, so candidates are only
    // trusted when their slug genuinely matches the query. Queries are the
    // full core title plus progressively shorter prefixes (subtitle words
    // like "arise from the shadow" kill AND-searches) and the raw titles.
    const queries = [];
    const push = (q) => { if (q && !queries.includes(q)) queries.push(q); };
    for (const t of titles.slice(0, 6)) {
      const c = coreTitle(t);
      if (!c) continue;
      push(c);
      const words = c.split(" ");
      if (words.length > 3) push(words.slice(0, 3).join(" "));
      if (words.length > 2) push(words.slice(0, 2).join(" "));
    }
    for (const t of titles.slice(0, 6)) {
      push(slugify(t));
    }
    for (const q of queries.slice(0, 10)) {
      const candidates = await searchSite(q);
      const want = slugify(q);
      // STRICT matching only — no blind "first series result" heuristic:
      // empty-search pages carry random popular posts (that's how a
      // Solo Leveling lookup once landed on Ranma 1/2).
      let picked =
        candidates.find((c) => c.type === "series-hindi" && c.slug === want) ||
        candidates.find((c) => c.type === "series-hindi" && (c.slug.startsWith(want) || want.startsWith(c.slug))) ||
        candidates.find((c) => c.type === "series-hindi" && (c.slug.includes(want) || want.includes(c.slug)));
      if (!picked) continue;
      const page = await adw(picked.url);
      if (!page.ok) continue;
      const p = parseSeriesPage(page.text);
      if (p.episodes.length === 0 && !isMovieHint) continue;
      // h1 verification: the page we found must NAME the requested show
      // (protects against near-miss slugs like "solo-leveling-reawakening")
      if (titles.length && !seriesTitleMatches(p.h1, titles) && !seriesTitleMatches(p.h1, [want.replace(/-/g, " ")])) continue;
      return { slug: picked.slug, url: picked.url, h1: p.h1, episodes: p.episodes, buckets: p.buckets };
    }
    return null;
  })();

  cacheSet(seriesCache, key, result, { ok: TTL_SERIES, err: TTL_ERR });
  return result;
}

// ── season-aware episode location ──────────────────────────────────────────

/**
 * Translate a COMBINED season/ep (TMDB numbers one season across several
 * AniList entries — e.g. AniBridge maps Apothecary Diaries S2 as s1e25-48)
 * into the SPLIT bucket key a site like AnimeDekho actually uses (s2e1-24).
 *
 * SINGLE-BOUNDARY ONLY (the Re:Zero fix, 2026-10-11): the translation is
 * only trusted when the target lands in the bucket IMMEDIATELY after the
 * mapping's own season. The old multi-bucket walk is what turned AniBridge's
 * quirky one-big-season numbering (Re:Zero tmdb s1e39 = S2P2E1) into S3E1 on
 * a site whose buckets are s1 1-13 / s2 1-25 / s3 1-16: it silently consumed
 * s1 (13) + s2 (25) and landed on s3e1 — the wrong season, same show, so the
 * embed title check couldn't catch it. A genuine combined→split translation
 * (Apothecary s1e25 → s2e1) always crosses exactly ONE boundary; anything
 * more means the site's season structure disagrees with the mapping source
 * and the position path below (split-cour aware) is the honest answer.
 * Only meaningful for RELATIVE buckets (min === 1); absolute-numbered series
 * (Shippuden s2 = 33-53) never need this — their eps match exactly.
 */
function carryTranslate(buckets, season, targetEp) {
  const idx = buckets.findIndex((b) => b.s === season);
  if (idx < 0) return null;
  let remaining = targetEp;
  let boundaries = 0;
  for (let i = idx; i < buckets.length; i++) {
    const b = buckets[i];
    if (b.min !== 1) return null; // absolute-numbered bucket — no carry
    if (remaining <= b.max - b.min + 1) {
      return boundaries <= 1 ? { s: b.s, e: b.min + remaining - 1 } : null;
    }
    remaining -= b.max - b.min + 1;
    boundaries++;
    if (boundaries > 1) return null; // walked past 2 buckets → structure mismatch
  }
  return null; // overflowed past the last season the site has
}

/**
 * Map (mapping, position, courOffset, anilistEp) → AnimeDekho embed key {s,e}.
 *
 * STRICT SEASON SEMANTICS (the Apothecary Diaries fix, 2026-10-10):
 * AnimeDekho had only S1 (1-24) and S2 (1-24) in Hindi, yet a Season 3
 * request happily served S1E1 — because the old code, on missing buckets,
 * fell through to ABSOLUTE matching (`x.e === ep`), and ep 1 "exists" in
 * Season 1. The user asked for S3, got S1. Never again:
 *
 *   1. AniBridge episode-level EXACT hit (season + targetEp) — the precise
 *      path (handles absolute AND relative numbering).
 *   2. Franchise position (AniList's TV-season index, SPLIT-COUR AWARE since
 *      2026-10-11) + courOffset — the entry-local ep plus the earlier parts'
 *      episode count matches the combined-season bucket (Re:Zero "Season 2
 *      Part 2" ep 1 = position 2 + offset 13 → s2e14). This now runs BEFORE
 *      the AniBridge carry translation: position comes from AniList's own
 *      prequel chain and can't be stale, while carry translations are only
 *      as trustworthy as the mapping source's season structure (see below).
 *      If the position's bucket doesn't exist on the site → the season is
 *      genuinely not dubbed → NULL (unavailable), NOT some other season.
 *   3. AniBridge combined→split carry (SINGLE boundary — see carryTranslate).
 *   4. Absolute cross-season matching survives ONLY for series whose
 *      buckets are absolute-numbered (any bucket starts above ep 1 —
 *      One Piece s21 = 892-976, Shippuden s2 = 33-53). Relative-bucketed
 *      shows NEVER fall through to absolute matching.
 */
function locateEpisode(series, mapping, ep, position, courOffset = 0) {
  if (!series) return null;
  const season = mapping?.season ?? null;
  const targetEp = mapping?.targetEp ?? null;
  const eps = series.episodes;
  const buckets = series.buckets;
  const absoluteNumbered = buckets.some((b) => b.min > 1);

  // 1 — AniBridge episode-level EXACT hit (most precise)
  if (season != null && targetEp != null) {
    const exact = eps.find((x) => x.s === season && x.e === targetEp);
    if (exact) return exact;
  }

  // 2 — season hint: the AniList franchise position wins over the stale
  // entry-level season (Fribb says "1" for every sequel of an umbrella show).
  // courOffset shifts a split-cour continuation's entry-local episode number
  // into the combined season's numbering (Re:Zero S2P2 ep 1 → s2e14).
  const hint = position != null ? position : season;
  if (hint != null) {
    const bucket = buckets.find((b) => b.s === hint);
    if (bucket) {
      // entry-local ep shifted into combined-season numbering for split-cour
      // continuations (Re:Zero S2P2 ep 1 → combined ep 14 → s2e14)
      const effEp = ep + courOffset;
      // plain anilist ep inside the bucket (relative numbering)
      const plain = eps.find((x) => x.s === hint && x.e === effEp);
      if (plain) return plain;
      if (!absoluteNumbered) {
        // ep overflows this season → next season's relative ep (Re:Zero S1
        // spans the site's s1 1-13 + s2 1-12 when AniBridge is missing)
        const carried = carryTranslate(buckets, hint, effEp);
        if (carried) {
          const hit = eps.find((x) => x.s === carried.s && x.e === carried.e);
          if (hit) return hit;
        }
        // Nth-episode-of-season guard (site numbering starting off-by-one)
        if (effEp >= 1 && effEp <= bucket.max - bucket.min + 1) {
          const idx = eps.find((x) => x.s === hint && x.e === bucket.min + effEp - 1);
          if (idx) return idx;
        }
      }
    } else if (!absoluteNumbered) {
      // The season the user is on does NOT exist on the site (partial Hindi
      // catalog — e.g. Apothecary S3). Honest answer: unavailable.
      return null;
    }
    // absolute-numbered series fall through to 3 (One Piece / Shippuden)
  }

  // 3 — AniBridge combined→split carry (single boundary only — a multi-bucket
  // walk means the mapping source's season structure disagrees with the
  // site's, and the split-cour-aware position path above already gave the
  // honest answer if it could)
  if (season != null && targetEp != null && !absoluteNumbered) {
    const carried = carryTranslate(buckets, season, targetEp);
    if (carried) {
      const hit = eps.find((x) => x.s === carried.s && x.e === carried.e);
      if (hit) return hit;
    }
  }

  // 4 — absolute cross-season match (LEGACY path, absolute series only,
  // or completely season-less mappings)
  if (absoluteNumbered || (season == null && position == null && targetEp == null)) {
    const abs = eps.find((x) => x.e === ep);
    if (abs) return abs;
  }
  return null;
}

// ── embed resolution + title verification ──────────────────────────────────

async function fetchEmbed(tmdbId, s, e) {
  const url = `${AD}/embed/${tmdbId}${s != null ? `/${s}-${e}` : ""}`;
  const r = await adw(url, `${AD}/`);
  if (!r.ok) return null;
  const title = decodeEntities(r.text.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "");
  const notFound = /not found/i.test(title);
  const cdn = extractCdnUrl(r.text);
  return { embedUrl: url, title, notFound, cdnUrl: cdn };
}

/** Does the embed page title name the show we asked for? */
function embedTitleMatches(embedTitle, titles) {
  if (!embedTitle) return false;
  const show = normTitle(embedTitle.split(" - ")[0]);
  if (!show) return false;
  for (const t of titles) {
    const c = normTitle(coreTitle(t));
    const f = normTitle(t);
    if (!c && !f) continue;
    if (c && (show === c || show.startsWith(c) || c.startsWith(show))) return true;
    if (f && (show === f || show.startsWith(f) || f.startsWith(show))) return true;
  }
  return false;
}

// ── full episode resolve (mapping → series → locate → embed) ──────────────

async function resolveEpisode(anilistId, epNum) {
  const key = `${Number(anilistId)}:${Number(epNum)}`;
  const cached = cacheGet(epCache, key);
  if (cached !== undefined) return cached;

  const result = await (async () => {
    const mapping = await resolveAniListMapping(anilistId, epNum);
    if (!mapping.candidates.length) return null;
    const titles = await getTitles(anilistId);
    // True TV-season index from AniList's own PREQUEL chain — the honest
    // season signal for entries whose Fribb/Simkl season is a stale "1".
    // courOffset = earlier parts' episodes for split-cour entries (S2P2).
    const position = mapping.franchisePosition ?? null;
    const courOffset = Number(mapping.courOffset) || 0;

    for (const cand of mapping.candidates.slice(0, 3)) {
      // movie path: /embed/{tmdb} directly
      if (cand.isMovie) {
        const emb = await fetchEmbed(cand.tmdbId, null, null);
        if (emb && emb.cdnUrl && (!titles.length || embedTitleMatches(emb.title, titles))) {
          return { cdnUrl: emb.cdnUrl, embedTitle: emb.title, tmdbId: cand.tmdbId, season: null, ep: null, isMovie: true, mapping: cand };
        }
        continue;
      }
      // series path: need the series page for bucket structure
      const series = await resolveSeries(anilistId, titles, false);
      const hit = series ? locateEpisode(series, cand, Number(epNum), position, courOffset) : null;
      // Candidate embed keys, best-first: the bucket-derived key (mirrors
      // the site's own catalog), then AniBridge's raw (season,targetEp) key
      // (works when the embed API accepts combined numbering the series
      // page doesn't list — rejected cleanly if the page has no CDN iframe).
      const keys = [];
      if (hit) keys.push({ s: hit.s, e: hit.e });
      if (cand.season != null && cand.targetEp != null) keys.push({ s: cand.season, e: cand.targetEp });
      for (const k of keys) {
        const emb = await fetchEmbed(cand.tmdbId, k.s, k.e);
        if (!emb || emb.notFound || !emb.cdnUrl) continue;
        if (titles.length && !embedTitleMatches(emb.title, titles)) continue;
        return { cdnUrl: emb.cdnUrl, embedTitle: emb.title, tmdbId: cand.tmdbId, season: k.s, ep: k.e, isMovie: false, mapping: cand };
      }
    }
    return null;
  })();

  cacheSet(epCache, key, result, { ok: TTL_OK, err: TTL_ERR });
  return result;
}

// ── real audio tracks from the ravok master m3u8 ──────────────────────────

const LANG_LABELS = {
  hin: "Hindi", tam: "Tamil", tel: "Telugu", ben: "Bengali", mal: "Malayalam",
  mar: "Marathi", kan: "Kannada", kor: "Korean",
};

const m3u8Cache = new Map(); // cdnUrl → { langs | null, expires }
// 30 min: an episode's audio-track set effectively never changes after
// publish (new dubs arrive as NEW episode buckets), and this cache sits
// under the route's 3 h SWR anyway — the shorter it is, the more users
// re-pay the cold ravok probe that made the dub list feel slow.
const M3U8_TTL = 30 * 60_000;

async function getRavokAudioLangs(cdnUrl) {
  const hit = m3u8Cache.get(cdnUrl);
  if (hit && Date.now() < hit.expires) return hit.langs;

  const langs = await (async () => {
    try {
      const hashM = String(cdnUrl).match(/\/video\/([A-Za-z0-9_-]+)/);
      const hash = hashM?.[1];
      if (!hash) return null;

      // 2026-10-10: the flaky /cdn/hls/* 403 rate-limit turned HARDER under
      // rapid fire — a single minted master URL sometimes 403s through all
      // 4 same-URL retries (verified live: same-URL ×4 → 403×4, while
      // re-minting a fresh md5 token between attempts landed a 200 within
      // 3 rounds). So: mint a FRESH master URL every round (new md5 =
      // new rate-limit bucket entry) and give each URL 2 quick tries.
      // Worst case ≈ 3 mints + 6 GETs + tight backoffs ≈ 10 s once, then the
      // result caches for 30 min.
      for (let round = 0; round < 3; round++) {
        if (round > 0) await sleep(250 + round * 500);
        const data = await ravokPost(
          `https://ravok.buzz/player/index.php?data=${hash}&do=getVideo`,
          cdnUrl,
          `hash=${hash}&r=${encodeURIComponent(AD + "/")}`,
        );
        if (!data.ok) continue;
        let master;
        try {
          const vj = JSON.parse(data.text);
          master = vj?.videoSource || vj?.securedLink;
        } catch { continue; }
        if (!master) {
          console.error("[animedekho] getVideo gave no master url for", cdnUrl);
          return null;
        }
        const m3u8 = await ravokMediaGet(master, cdnUrl, 2);
        if (!m3u8.ok) continue;
        const langs = [...String(m3u8.text || "").matchAll(/#EXT-X-MEDIA:TYPE=AUDIO,[^\n]*LANGUAGE="([^"]+)"/g)]
          .map((m) => m[1]);
        if (!langs.length) {
          console.error("[animedekho] master m3u8 had no AUDIO tracks for", cdnUrl, "len", m3u8.text.length);
          return null;
        }
        return [...new Set(langs)];
      }
      console.error("[animedekho] master m3u8 fetch failed (3 fresh-token rounds) for", cdnUrl);
      return null;
    } catch {
      return null;
    }
  })();

  m3u8Cache.set(cdnUrl, { langs, expires: Date.now() + (langs ? M3U8_TTL : TTL_ERR) });
  return langs;
}

function langToCode(l) {
  if (l === "jpn" || l === "und") return "sub";
  if (l === "eng") return "dub";
  if (LANG_LABELS[l]) return l;
  return null;
}

// ── provider API (stream-handler contract) ─────────────────────────────────

async function handleWatch(anilistId, audio, epNum) {
  // Map our audio codes onto ravok languages; reject unknown codes.
  const ravokLang =
    audio === "sub" ? "jpn" :
    audio === "dub" ? "eng" :
    LANG_LABELS[audio] ? audio : null;

  const base = { anilistId: Number(anilistId), episode: Number(epNum), audio };

  if (!ravokLang) {
    return json({ ...base, streams: [] });
  }

  const resolved = await resolveEpisode(anilistId, epNum);
  if (!resolved) {
    return json({ ...base, streams: [] });
  }

  return json({
    ...base,
    languageName: audio === "sub" ? "Japanese" : audio === "dub" ? "English" : LANG_LABELS[audio],
    streams: [{
      url: resolved.cdnUrl,
      type: "embed",
      server: `AnimeDekho-${audio}`,
      isActive: true,
    }],
  });
}

// Real per-episode audio list — drives the UI audio picker (only tracks the
// episode's master playlist actually carries).
export async function getAudioOptions(anilistId, epNum) {
  const resolved = await resolveEpisode(anilistId, epNum);
  if (!resolved) return [];
  const langs = await getRavokAudioLangs(resolved.cdnUrl);
  if (!langs || !langs.length) {
    // playlist unreadable → report the site's core offering honestly-ish:
    // AnimeDekho is a Hindi-dub site, every episode carries Hindi at minimum.
    return [{ code: "hin", label: "Hindi" }];
  }
  const out = [];
  for (const l of langs) {
    const code = langToCode(l);
    if (!code) continue;
    if (code === "sub") out.push({ code: "sub", label: "Japanese" });
    else if (code === "dub") out.push({ code: "dub", label: "English" });
    else out.push({ code, label: LANG_LABELS[code] });
  }
  // de-dup (sub/dub can only appear once) and Hindi-first for discoverability
  const seen = new Set();
  const ordered = [];
  for (const o of out) { if (!seen.has(o.code)) { seen.add(o.code); ordered.push(o); } }
  ordered.sort((a, b) => (a.code === "hin" ? -1 : b.code === "hin" ? 1 : 0));
  return ordered;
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
      const m = url.pathname.match(/^\/watch\/hd\/(\d+)\/(sub|dub|hin|tam|tel|ben|mal|mar|kan|kor)\/hd-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};

// Debug helper for the lab page.
export async function debugResolve(anilistId, epNum) {
  const mapping = await resolveAniListMapping(anilistId, epNum);
  const titles = await getTitles(anilistId);
  const series = await resolveSeries(anilistId, titles, mapping.candidates[0]?.isMovie);
  const resolved = await resolveEpisode(anilistId, epNum);
  return {
    franchisePosition: mapping.franchisePosition ?? null,
    mapping,
    titles,
    series,
    resolved,
  };
}
