/**
 * /api/test/* — AnimeDekho + Abyss TEST-ONLY endpoints.
 *
 * These power the /test/animedekho and /test/abyss lab pages. The mapping
 * chain here mirrors production exactly (core/anilist-tmdb.js + the
 * providers/animedekho.js pipeline) so what the user verifies in the lab is
 * what production serves.
 *
 * Everything hitting animedekho.tv / ravok.buzz / abyssplayer.com goes
 * through the curl-impersonate-chrome BARE binary (Cloudflare JA3 pass —
 * same recipe as the reanime provider). GitHub / AniBridge / Simkl use
 * plain node fetch.
 */
import { Router, type Request, type Response } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IMP_BIN } from "../anivexa/core/imp-bin.js";

const execFileAsync = promisify(execFile);

const router = Router();

// ── shared fetch helpers ─────────────────────────────────────────────────────

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

interface AdwResult {
  ok: boolean;
  status?: number;
  finalUrl?: string;
  text?: string;
  err?: string;
  ms: number;
}

/** Cloudflare-safe GET via curl-impersonate-chrome. Follows redirects and
 *  reports the final URL (needed for the anilist.php badge redirect check). */
async function adw(url: string, referer?: string): Promise<AdwResult> {
  const t0 = Date.now();
  const args = [
    "--silent", "--show-error", "--max-time", "25",
    "-L", "-w", "\n__ADW__%{http_code} %{url_effective}",
    "-A", UA,
    "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "-H", "Accept-Language: en-US,en;q=0.5",
  ];
  if (referer) args.push("-H", `Referer: ${referer}`);
  args.push(url);
  try {
    const { stdout } = await execFileAsync(IMP_BIN, args, {
      timeout: 30_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const marker = stdout.lastIndexOf("\n__ADW__");
    const text = marker >= 0 ? stdout.slice(0, marker) : stdout;
    const meta = marker >= 0 ? stdout.slice(marker + 8).trim().split(" ") : [];
    return {
      ok: true,
      status: Number(meta[0]) || 200,
      finalUrl: meta[1] || url,
      text,
      ms: Date.now() - t0,
    };
  } catch (e: any) {
    return { ok: false, err: String(e?.message || e), ms: Date.now() - t0 };
  }
}

const num = (v: unknown, fallback = NaN) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// Lazy handles into the production JS modules (dynamic import keeps the raw
// provider files out of the TS compile).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _mappingMod: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adProviderMod: any = null;
async function getMods() {
  if (!_mappingMod) {
    // @ts-ignore — plain-JS module
    _mappingMod = await import("../anivexa/core/anilist-tmdb.js");
  }
  if (!_adProviderMod) {
    // @ts-ignore — plain-JS module
    _adProviderMod = await import("../anivexa/providers/animedekho.js");
  }
  return { mapping: _mappingMod, ad: _adProviderMod };
}

// ── page parsers (kept local for the standalone endpoints below) ───────────

interface SeasonBucket { s: number; min: number; max: number; count: number }

function parseSeriesPage(html: string) {
  const h1 = html.match(/<h1[^>]*>([^<]+)/i)?.[1]?.trim() ?? null;
  const badgeIds = [...new Set([...html.matchAll(/anilist\.php\?id=(\d+)/g)].map((m) => num(m[1])))];
  const epiMap = new Map<string, { s: number; e: number; slug: string }>();
  for (const m of html.matchAll(/\/epi\/([^"\/]+)\//g)) {
    const slug = m[1];
    const em = slug.match(/(\d+)x(\d+)$/);
    if (!em) continue;
    epiMap.set(slug, { s: num(em[1]), e: num(em[2]), slug });
  }
  const episodes = [...epiMap.values()].sort((a, b) => a.s - b.s || a.e - b.e);
  const buckets = new Map<number, SeasonBucket>();
  for (const ep of episodes) {
    const b = buckets.get(ep.s);
    if (!b) buckets.set(ep.s, { s: ep.s, min: ep.e, max: ep.e, count: 1 });
    else { b.min = Math.min(b.min, ep.e); b.max = Math.max(b.max, ep.e); b.count++; }
  }
  return { h1, badgeIds, episodes, seasons: [...buckets.values()].sort((a, b) => a.s - b.s) };
}

const CDN_HOSTS = ["ravok.buzz", "as-cdn26.top", "as-cdn21.top", "as-cdn28.top"];

function extractCdnUrl(html: string): string | null {
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
    try {
      const u = new URL(m[1]);
      if (CDN_HOSTS.includes(u.hostname)) return m[1];
    } catch { /* ignore malformed */ }
  }
  return null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(num(d)));
}

// ── GET /api/test/animedekho/map/stats — dataset sizes ─────────────────────

router.get("/animedekho/map/stats", async (_req: Request, res: Response) => {
  try {
    const { mapping } = await getMods();
    res.json({ ok: true, ...(await mapping.mappingStats()) });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// ── GET /api/test/animedekho/map/:anilistId — all 3 sources + candidates ───
//
// Shows exactly what each source says (AniBridge episode-level ranges, Fribb
// entry, Simkl record) and the resulting vote-ordered TMDB candidates — the
// same resolver production uses (core/anilist-tmdb.js).

router.get("/animedekho/map/:anilistId", async (req: Request, res: Response) => {
  const id = num(req.params.anilistId);
  const ep = num(req.query.ep, 1);
  if (!id) return res.status(400).json({ ok: false, error: "bad anilist id" });
  try {
    const { mapping } = await getMods();
    const out = await mapping.resolveAniListMapping(id, ep || 1);
    res.json({ ok: true, ...out });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// ── GET /api/test/animedekho/verify/:tmdbId — badge redirect cross-check ────
//
// animedekho.tv/download/map/anilist.php?id={tmdb} 302 → anilist.co/anime/{id}
// AnimeDekho's OWN TMDB→AniList map. For separate-TMDB entries (Naruto,
// Shippuden) it returns the SAME AniList id we started from — a perfect
// two-way verification. For same-entry seasons (Solo Leveling 127532) it
// returns the franchise's PRIMARY AniList id — a franchise-level check only;
// the season comes from AniBridge/Fribb.

router.get("/animedekho/verify/:tmdbId", async (req: Request, res: Response) => {
  const tmdbId = num(req.params.tmdbId);
  if (!tmdbId) return res.status(400).json({ ok: false, error: "bad tmdb id" });
  const url = `https://animedekho.tv/download/map/anilist.php?id=${tmdbId}`;
  const r = await adw(url);
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const m = r.finalUrl?.match(/anilist\.co\/anime\/(\d+)/);
  res.json({
    ok: true,
    tmdbId,
    badgeUrl: url,
    finalUrl: r.finalUrl,
    anilistId: m ? num(m[1]) : null,
    ms: r.ms,
  });
});

// ── GET /api/test/animedekho/search?q= ───────────────────────────────────────

router.get("/animedekho/search", async (req: Request, res: Response) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ ok: false, error: "missing ?q=" });
  const r = await adw(`https://animedekho.tv/?s=${encodeURIComponent(q)}`);
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const seen = new Set<string>();
  const results: { type: string; slug: string; url: string }[] = [];
  for (const m of r.text!.matchAll(
    /href="(https:\/\/animedekho\.(?:tv|app)\/(series-hindi|movie-hindi)\/([^"\/]+)\/)"/g,
  )) {
    const key = m[2] + "/" + m[3];
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ type: m[2], slug: m[3], url: m[1] });
  }
  res.json({ ok: true, q, count: results.length, results, ms: r.ms });
});

// ── GET /api/test/animedekho/series/:type/:slug ──────────────────────────────

router.get("/animedekho/series/:type/:slug", async (req: Request, res: Response) => {
  const { type, slug } = req.params;
  if (!/^(series-hindi|movie-hindi)$/.test(type) || !/^[a-z0-9-]+$/i.test(slug)) {
    return res.status(400).json({ ok: false, error: "bad path" });
  }
  const r = await adw(`https://animedekho.tv/${type}/${slug}/`);
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const p = parseSeriesPage(r.text!);
  res.json({
    ok: true,
    path: `${type}/${slug}`,
    h1: p.h1,
    badgeIds: p.badgeIds,
    seasonCount: p.seasons.length,
    seasons: p.seasons,
    episodeCount: p.episodes.length,
    episodes: p.episodes.slice(0, 2000),
    ms: r.ms,
  });
});

// ── GET /api/test/animedekho/embed/:tmdbId/:s/:e (and movie form /:tmdbId) ───

router.get(["/animedekho/embed/:tmdbId/:s/:e", "/animedekho/embed/movie/:tmdbId"], async (req: Request, res: Response) => {
  const tmdbId = num(req.params.tmdbId);
  if (!tmdbId) return res.status(400).json({ ok: false, error: "bad tmdb id" });
  const isMovie = req.path.includes("/movie/");
  const url = isMovie
    ? `https://animedekho.tv/embed/${tmdbId}`
    : `https://animedekho.tv/embed/${tmdbId}/${num(req.params.s)}-${num(req.params.e)}`;
  const r = await adw(url, "https://animedekho.tv/");
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const title = decodeEntities(r.text!.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "");
  const notFound = /not found/i.test(title);
  const cdn = extractCdnUrl(r.text!);
  res.json({
    ok: true,
    embedUrl: url,
    title,
    notFound,
    cdnUrl: cdn,
    cdnHost: cdn ? new URL(cdn).hostname : null,
    ms: r.ms,
  });
});

// ── GET /api/test/animedekho/player-info?url= — ravok page analysis ─────────

router.get("/animedekho/player-info", async (req: Request, res: Response) => {
  const raw = String(req.query.url || "");
  let host = "";
  try { host = new URL(raw).hostname; } catch { /* fallthrough */ }
  if (!CDN_HOSTS.includes(host)) {
    return res.status(400).json({ ok: false, error: "url must be a known CDN player host" });
  }
  const r = await adw(raw, "https://animedekho.tv/");
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const t = r.text!;
  const audio = t.match(/defaultAudio\s*=\s*\[[^\]]*\]/)?.[0] ?? null;
  res.json({
    ok: true,
    url: raw,
    audioVar: audio,
    audioTracks: audio ? [...audio.matchAll(/"(\w+)"/g)].map((m) => m[1]) : [],
    adScriptPresent: /fentpsyllid/.test(t),
    adScriptSkipKeywords: ["watchanimeworld", "animesky", "animedekho", "toonstream", "toon-stream"],
    jwplayer: /jwplayer|jw_player/i.test(t),
    hls: /hls\.js|Hls\b/.test(t),
    p2pTrackers: /wss:\/\/tracker/.test(t),
    roRedirect: /ro_redirect/.test(t),
    ms: r.ms,
  });
});

// ── GET /api/test/animedekho/e2e?anilist=&ep= — full production pipeline ─────
//
// Mirrors providers/animedekho.js exactly, with per-step timings:
//   1. AniBridge   episode-level: anilist:{id} → tmdb_show:{tmdb}:s{N} + the
//                  source range covering ?ep → season + TARGET episode number
//   2. Fribb       entry-level: tmdb {tv|movie} + season + simkl_id
//   3. Simkl       /search/id?anilist= → /anime/{simkl} → tmdb + titles
//   4. Vote        candidates best-first (ties → AniBridge range match wins)
//   5. Badge       AnimeDekho's own TMDB→AniList map (franchise check)
//   6. Title       AniList GraphQL titles (search + embed-title verification)
//   7. Series      search → slug pick → episode buckets {s}x{e}
//   8. Locate      SEASON-AWARE: bucket s===mapping.season first, then target
//                  ep (AniBridge) / plain ep / Nth-in-bucket. THE SOLO
//                  LEVELING S2 FIX: 176496 → TMDB 127532 s2 → key 2-1, not 1-1.
//   9. Embed       /embed/{tmdb}/{s}-{e} → ravok.buzz CDN URL; the embed page
//                  TITLE is the ground truth (wrong-show mappings rejected)
//  10. Audio       ravok getVideo → master m3u8 → real per-episode languages

router.get("/animedekho/e2e", async (req: Request, res: Response) => {
  const anilistId = num(req.query.anilist);
  const ep = num(req.query.ep, 1) || 1;
  if (!anilistId) {
    return res.status(400).json({ ok: false, error: "need ?anilist= (and optional ?ep=)" });
  }
  const steps: any[] = [];
  const t0 = Date.now();

  let mappingOut: any = null;
  try {
    const { mapping } = await getMods();
    const tA = Date.now();
    mappingOut = await mapping.resolveAniListMapping(anilistId, ep);
    const src = mappingOut.sources;
    steps.push({
      id: "anibridge", label: "AniBridge (episode-level)", ok: !!src.anibridge?.length, ms: 0,
      detail: src.anibridge?.length
        ? {
            targets: src.anibridge,
            note: "ranges are AniList→TMDB episode maps; the range covering ?ep gives the season + TARGET episode (handles absolute-numbered seasons like Shippuden s2=33-53 AND relative ones like Solo Leveling s2=1-13)",
          }
        : { note: "no AniBridge entry" },
    });
    steps.push({
      id: "fribb", label: "Fribb (entry-level)", ok: !!src.fribb?.length, ms: 0,
      detail: src.fribb?.length ? { entries: src.fribb } : { note: "no Fribb entry" },
    });
    steps.push({
      id: "simkl", label: "Simkl (cross-check)", ok: !!src.simkl, ms: 0,
      detail: src.simkl ?? { note: "no Simkl record (or API hiccup)" },
    });
    steps.push({
      id: "vote", label: "Vote → TMDB candidates (best-first)", ok: mappingOut.candidates.length > 0, ms: Date.now() - tA,
      detail: { candidates: mappingOut.candidates },
    });
  } catch (e: any) {
    steps.push({ id: "mapping", label: "Mapping chain", ok: false, detail: { error: String(e?.message || e) } });
  }
  if (!mappingOut?.candidates?.length) {
    return res.json({ ok: false, steps, verdict: { error: "no TMDB candidate from any source" }, ms: Date.now() - t0 });
  }

  // full production resolve (title + series + locate + embed + verification)
  let debug: any = null;
  try {
    const { ad } = await getMods();
    const tB = Date.now();
    debug = await ad.debugResolve(anilistId, ep);
    const d = debug;
    steps.push({
      id: "title", label: "AniList titles (search + verification)", ok: d.titles.length > 0, ms: 0,
      detail: { titles: d.titles.slice(0, 8) },
    });
    steps.push({
      id: "series", label: "AnimeDekho series page", ok: !!d.series, ms: 0,
      detail: d.series
        ? {
            slug: d.series.slug, h1: d.series.h1,
            seasons: d.series.buckets,
            episodeCount: d.series.episodes.length,
            note: "buckets mirror TMDB season numbering (Shippuden s2 = 33-53 absolute; Solo Leveling s2 = 1-13 relative)",
          }
        : { note: "no series page found on animedekho.tv (not in the Hindi catalog)" },
    });
    steps.push({
      id: "locate", label: "SEASON-AWARE episode locate", ok: !!d.resolved, ms: 0,
      detail: d.resolved
        ? {
            tmdbId: d.resolved.tmdbId, season: d.resolved.season, ep: d.resolved.ep,
            isMovie: d.resolved.isMovie,
            embedKey: d.resolved.isMovie ? "(movie)" : `${d.resolved.season}-${d.resolved.ep}`,
            note: d.resolved.season != null && d.resolved.ep != null
              ? `embed key ${d.resolved.season}-${d.resolved.ep} — season comes from the mapping (the Solo Leveling S2 fix)`
              : "movie embed",
          }
        : { ep, note: "episode not located (outside the Hindi dub catalog)" },
    });
    steps.push({
      id: "embed", label: "Embed → ravok CDN + title verification", ok: !!d.resolved?.cdnUrl, ms: Date.now() - tB,
      detail: d.resolved
        ? {
            embedTitle: d.resolved.embedTitle,
            cdnUrl: d.resolved.cdnUrl,
            cdnHost: d.resolved.cdnUrl ? new URL(d.resolved.cdnUrl).hostname : null,
          }
        : { note: "no embed resolved" },
    });
  } catch (e: any) {
    steps.push({ id: "resolve", label: "Production resolve", ok: false, detail: { error: String(e?.message || e) } });
  }

  // badge cross-verify for the winning tmdb
  const winner = debug?.resolved?.tmdbId ?? mappingOut.candidates[0].tmdbId;
  const badge = await adw(`https://animedekho.tv/download/map/anilist.php?id=${winner}`);
  const badgeAnilist = badge.finalUrl?.match(/anilist\.co\/anime\/(\d+)/);
  const badgeId = badgeAnilist ? num(badgeAnilist[1]) : null;
  const badgeMatch = badgeId === anilistId;
  steps.push({
    id: "badge", label: "Badge cross-verify (AnimeDekho's TMDB→AniList map)", ok: badge.ok, ms: badge.ms,
    detail: {
      tmdbId: winner, finalUrl: badge.finalUrl, anilistFromBadge: badgeId,
      anilistExpected: anilistId,
      note: badgeMatch
        ? "PERFECT two-way match (separate TMDB entry, like Naruto)"
        : "franchise-level match only (same-TMDB-entry seasons return the franchise's primary AniList id — the season comes from AniBridge/Fribb; the embed TITLE verification is the entry-level ground truth)",
    },
  });

  // real audio languages from the ravok master playlist
  let audioLangs: string[] | null = null;
  if (debug?.resolved?.cdnUrl) {
    try {
      const { ad } = await getMods();
      // internal helper isn't exported; use getAudioOptions which maps to UI codes
      const options = await ad.getAudioOptions(anilistId, ep);
      steps.push({
        id: "audio", label: "ravok master m3u8 audio tracks (real)", ok: options.length > 0, ms: 0,
        detail: { options, note: "parsed from the episode's HLS master playlist — what the UI audio picker will show for Lime" },
      });
      audioLangs = options.map((o: any) => o.code);
    } catch (e: any) {
      steps.push({ id: "audio", label: "ravok audio tracks", ok: false, detail: { error: String(e?.message || e) } });
    }
  }

  const cdnUrl = debug?.resolved?.cdnUrl ?? null;
  res.json({
    ok: !!cdnUrl,
    steps,
    verdict: {
      tmdbId: winner,
      season: debug?.resolved?.season ?? null,
      embedKey: debug?.resolved?.isMovie ? "(movie)" : debug?.resolved ? `${debug.resolved.season}-${debug.resolved.ep}` : null,
      embedTitle: debug?.resolved?.embedTitle ?? null,
      seriesSlug: debug?.series?.slug ?? null,
      cdnUrl,
      audioOptions: audioLangs,
      badgeMatch,
      error: cdnUrl ? null : "no CDN iframe resolved",
    },
    ms: Date.now() - t0,
  });
});

// ── GET /api/test/abyss/info?hash= — abyssplayer.com ad-mechanism analysis ───

router.get("/abyss/info", async (req: Request, res: Response) => {
  const hash = String(req.query.hash || "").trim();
  if (!/^[A-Za-z0-9_-]{4,16}$/.test(hash)) {
    return res.status(400).json({ ok: false, error: "bad ?hash=" });
  }
  const url = `https://abyssplayer.com/${hash}`;
  const r = await adw(url);
  if (!r.ok) return res.status(502).json({ ok: false, error: r.err });
  const t = r.text!;
  const scripts = [...t.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  res.json({
    ok: true,
    url,
    status: r.status,
    scripts,
    popupWindowOpen: /window\.open\s*\(/.test(t),
    syntheticBlankClick: /_blank/.test(t) && /\.click\(\)/.test(t),
    antiTamperChecks: /isUseExtension|nativecode/i.test(t),
    googleAnalytics: /googletagmanager|gtag\(/.test(t),
    jwplayer: /jwplayer/i.test(t),
    vastVpaid: /vast|vpaid/i.test(t),
    frameBuster: /top\.location\s*==\s*self\.location/.test(t),
    ms: r.ms,
    note: "ads are click-popunders gated on window.open returning a live window (open.closed checked 50ms later). The /abyss relay's fake window.open satisfies the check without ever opening a popup — playback proceeds, zero ads.",
  });
});

export default router;
