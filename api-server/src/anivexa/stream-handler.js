/**
 * Anivexa streaming bridge — KOTO VERSION.
 *
 * THREE providers, one per server (user spec 2026-12-04):
 *   - Kiwi  (core)      — KotoPlay's OWN official player (kotoplay.to
 *                         "Vidstream-2" embed — the default + recommended)
 *   - Lime  (hd)        — AnimeDekho ravok.buzz embed, HINDI + 10 more
 *                         languages (the built-in Hindi server, restored)
 *   - Plum  (vidstream) — AniKoto (anikototv.bz) Vidstream/Vidstack player
 *                         embeds — megaplay.buzz /stream/s-2/… pages
 *
 * Server names are 4-letter FRUITS (user spec) — stable identifiers stay
 * machine-friendly (core/hd/vidstream) while everything the user sees is
 * the fruit label.
 *
 * Every Megaplay-family embed (Kiwi's KotoPlay links + Plum's AniKoto links)
 * routes through our own /koto.to relay page — the relay URL contains
 * "koto.to" plus a whitelisted-brand ?r= marker, and the megaplay CDN sees
 * the relay page's full URL as the Referer, so the player loads ZERO ad
 * scripts. Lime's ravok.buzz embed routes through our /animedekho relay
 * (referrer-keyword ad-skip + the sandbox the user specified — see app.ts).
 * No video bytes are ever proxied.
 */
// @ts-nocheck
import { makeHandler as makeKotoHandler, getAudioOptions as kotoAudioOptions } from "./providers/koto.js";
import * as adMod             from "./providers/animedekho.js";
import { makeHandler as makeAnikotoHandler, getAudioOptions as anikotoAudioOptions } from "./providers/anikoto.js";
import { signProxyUrl }  from "./core/proxy-sign.js";

/**
 * Wrap a third-party EMBED url for the browser's <iframe src>.
 *
 * Megaplay-family embeds (KotoPlay's and AniKoto's Vidstream players) carry
 * ads. The CDN behind them skips ads for a whitelisted referrer domain, so
 * those embeds are routed through our own /koto.to relay page: the relay
 * renders the real player inside an <iframe referrerpolicy="unsafe-url">,
 * which forwards the relay page's FULL URL — containing koto.to + the
 * whitelisted-brand ?r= marker — as the Referer. The relay itself is
 * embedded as a same-origin iframe by the watch page, so koto.to never
 * shows up in the address bar.
 *
 * ravok.buzz embeds (Lime / AnimeDekho) route through our /animedekho relay
 * instead: that page's URL contains the keyword ravok's ad script checks
 * (so the popunder script never loads) AND it renders the player inside a
 * sandbox="allow-scripts allow-same-origin" iframe — popups impossible.
 * The requested audio language rides along as &a= and the relay post-
 * messages ravok's own audioLanguage bridge (Hindi first by default).
 * The ?r= marker is PER PROVIDER (user spec 2026-12-04 — “just change the
 * two domains”, one per server; the relay mechanism itself stays untouched):
 *   • Kiwi (core / KotoPlay)    → r=kotoplay.to — KotoPlay's official domain,
 *     the brand its anitube player (/stream/s-2/…?anitube=true&atpv=51)
 *     accepts as its own partner referrer.
 *   • Plum (vidstream / AniKoto) → r=anichi.to — AniKoto's OLD domain, the
 *     brand its videojs/Vidstack player (/videojs/stream/s-2/…) accepts.
 */
// Per-provider megaplay brand domain for the relay's ?r= referrer marker
// (default: kotoplay.to — the KotoPlay server's official domain).
const EMBED_BRAND_DOMAINS = {
  core: "kotoplay.to",
  vidstream: "anichi.to",
};

function buildEmbedUrl(rawUrl, lang, providerName) {
  try {
    const { hostname } = new URL(rawUrl);
    // ravok / AnimeDekho CDN embed hosts → /animedekho sandbox relay
    if (RAVOK_EMBED_HOSTS.includes(hostname)) {
      let u;
      try { u = btoa(rawUrl); } catch { u = rawUrl; }
      const l = RAVOK_LANG[lang] || "hin";
      return `/animedekho?u=${encodeURIComponent(u)}&a=${l}`;
    }
  } catch {
    /* unparsable → safest path is the relay */
  }
  let u = rawUrl;
  try {
    u = btoa(rawUrl); // base64 like the relay page expects
  } catch {
    u = rawUrl; // non-latin1 → pass through (relay accepts plain URLs too)
  }
  // The ?r= marker puts the PROVIDER's own megaplay partner-brand domain
  // into the relay page's FULL URL (per-server, user spec 2026-12-04):
  //   Kiwi → kotoplay.to (KotoPlay's official domain) · Plum → anichi.to
  // (AniKoto's old domain). The megaplay player page reads document.referrer
  // (this relay URL, forwarded whole by referrerpolicy="unsafe-url") and
  // substring-matches it against its partner-domain list to decide which
  // ad script to load — a referrer containing a whitelisted brand domain
  // gets the clean, no-3p-ads treatment, and the jw-style player
  // (/stream/s-2/… anitube build) only proceeds to actual playback for such
  // referrers. Our visible relay path stays /koto.to as requested.
  const brand = EMBED_BRAND_DOMAINS[providerName] ?? "kotoplay.to";
  return `/koto.to?u=${encodeURIComponent(u)}&r=${brand}`;
}

// ravok / AnimeDekho CDN embed hosts → /animedekho sandbox relay
const RAVOK_EMBED_HOSTS = [
  "ravok.buzz",
  "as-cdn26.top",
  "as-cdn21.top",
  "as-cdn28.top",
];

// our audio codes → ravok language codes (ravok: hin tam tel ben mal mar kan eng kor jpn und)
const RAVOK_LANG = {
  sub: "jpn", dub: "eng", hin: "hin", tam: "tam", tel: "tel", ben: "ben",
  mal: "mal", mar: "mar", kan: "kan", kor: "kor",
};

// The three-server lineup (user spec 2026-12-04):
//   Kiwi  = KotoPlay's own default player ("Vidstream-2") — recommended
//   Lime  = AnimeDekho — the built-in HINDI server (ravok.buzz, 11 languages)
//   Plum  = AniKoto (anikototv.bz) — Vidstream/Vidstack player embeds
const PROVIDERS = [
  { name: "core",      handler: makeKotoHandler("Vidstream-2"), getAudioOptions: kotoAudioOptions     },
  { name: "hd",        handler: adMod.default,                   getAudioOptions: adMod.getAudioOptions  },
  { name: "vidstream", handler: makeAnikotoHandler(),            getAudioOptions: anikotoAudioOptions   },
];

// Kiwi is the recommended default — KotoPlay's own official player.
export const DEFAULT_PROVIDER = "core";

// Fruit labels (user spec: four-letter fruit server names).
//   Kiwi = KotoPlay official player (default) · Lime = AnimeDekho ravok
//   (HINDI + multi-language) · Plum = AniKoto (anikototv.bz) Vidstack player
export const PROVIDER_LABELS = {
  core:      "Kiwi",
  hd:        "Lime",
  vidstream: "Plum",
};

// Fallback order — Kiwi first (default/recommended), then the rest.
const FALLBACK_ORDER = ["core", "hd", "vidstream"];

function getProvider(name) {
  return PROVIDERS.find((p) => p.name === name) ?? null;
}

// Route a direct HLS/mp4 URL through our own same-origin proxy (see
// routes/proxy.ts) so the browser doesn't need to (and can't) set a custom
// Referer header itself. The URL is signed (see core/proxy-sign.js) so the
// proxy can trust it regardless of which random CDN hostname the provider
// mirror happened to hand out this time.
function buildProxiedUrl(url, referer) {
  return signProxyUrl(url, referer);
}

/**
 * Pull a direct HLS URL (+ referer, if the entry carries one) out of any
 * provider's JSON response shape. Tags the result with its real `type` so
 * the caller knows whether it's an actual media URL (proxy it) or a
 * third-party embed page (use it as an iframe src instead — proxying an
 * HTML page through the HLS/media proxy just serves junk to the player,
 * which looked like a "stuck" server to the user).
 */
function extractStreamUrl(data) {
  if (typeof data.stream_url === "string" && data.stream_url.startsWith("http")) return { url: data.stream_url, referer: data.referer ?? null, type: "hls" };
  if (typeof data.url === "string" && data.url.startsWith("http")) return { url: data.url, referer: data.referer ?? null, type: "hls" };
  if (typeof data.hls === "string" && data.hls.startsWith("http")) return { url: data.hls, referer: data.referer ?? null, type: "hls" };
  if (typeof data.streamUrl === "string" && data.streamUrl.startsWith("http")) return { url: data.streamUrl, referer: data.referer ?? null, type: "hls" };

  const arr =
    Array.isArray(data.streams) ? data.streams :
    Array.isArray(data.links)   ? data.links   :
    Array.isArray(data.sources) ? data.sources : [];

  for (const s of arr) {
    if (s && (s.type === "hls" || (s.url && s.url.includes(".m3u8"))) && s.url) {
      return { url: s.url, referer: s.referer ?? null, type: "hls" };
    }
  }
  for (const s of arr) {
    if (s && typeof s.url === "string" && s.url.startsWith("http")) {
      return { url: s.url, referer: s.referer ?? null, type: s.type === "embed" ? "embed" : "hls" };
    }
  }
  return null;
}

function extractSubtitles(data) {
  if (Array.isArray(data.subtitles)) return data.subtitles;
  if (Array.isArray(data.tracks))    return data.tracks;
  return [];
}

const PROVIDER_TIMEOUT_MS = 18_000; // 18 s per provider

/**
 * Fetch a stream from exactly ONE named provider — no racing. The caller
 * (the UI's provider tabs) decides which provider to ask.
 *
 * @param {string} anilistId
 * @param {string} providerName  "core" | "hd" | "vidstream"
 * @param {"sub"|"dub"|"hin"|"tam"|"tel"|"ben"|"mal"|"mar"|"kan"|"kor"} lang
 * @param {number} epNum
 * @returns {Promise<object|null>}
 */
async function fetchFromProvider(p, anilistId, lang, epNum) {
  const url = `http://localhost/watch/${p.name}/${anilistId}/${lang}/${p.name}-${epNum}`;
  try {
    const ac    = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROVIDER_TIMEOUT_MS);
    const req   = new Request(url, { signal: ac.signal });
    let resp;
    try {
      resp = await p.handler.fetch(req, {});
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return null;
    const data = await resp.json();
    const extracted = extractStreamUrl(data);
    if (!extracted) return null;
    const isEmbed = extracted.type === "embed";
    // Actual media URLs (HLS/mp4) always route through our own proxy — not
    // just when a referer is required. Some CDNs (AniZone's vid-cdn.xyz)
    // lock their Access-Control-Allow-Origin down to their own site, which
    // silently blocks the browser's fetch/hls.js requests with no
    // network-tab error obvious to the end user — routing everything
    // through our own same-origin proxy (which always sends
    // `Access-Control-Allow-Origin: *`) sidesteps that regardless of
    // whether the provider happens to need a Referer too.
    // Embed pages (KotoPlay's megaplay players) become the iframe's src:
    // every koto embed goes through our own /koto.to relay (ad-skip
    // referrer trick — the relay URL contains koto.to plus the provider's
    // whitelisted-brand ?r= marker: kotoplay.to for Kiwi, anichi.to for Plum).
    const streamUrl = isEmbed
      ? buildEmbedUrl(extracted.url, lang, p.name)
      : buildProxiedUrl(extracted.url, extracted.referer);
    return {
      streamUrl,
      isEmbed,
      provider:    p.name,
      providerLabel: PROVIDER_LABELS[p.name] ?? p.name,
      artworkUrl:  data.thumbnail ?? data.poster ?? null,
      subtitles:   extractSubtitles(data),
      isHardSub:   false,
      currentLang: lang,
      languageName: data.languageName ?? null,
    };
  } catch {
    return null;
  }
}

export async function streamFromProvider(anilistId, providerName, lang, epNum) {
  const p = getProvider(providerName);
  if (!p) return null;
  return fetchFromProvider(p, anilistId, lang, epNum);
}

/**
 * Fetch a stream for the requested provider and audio track.
 *
 * NO CROSS-PROVIDER FALLBACK (per user spec):
 *   Each server stands on its own. If the koto provider can't return a
 *   stream for the requested server+audio, the UI shows "Stream
 *   Unavailable" — we do NOT silently switch to another server. The user
 *   picks the server explicitly, and switching behind their back is worse
 *   UX than showing "not available".
 *
 *   Same-provider other-language fallback is preserved: if the user picked
 *   "dub" but the server only has "sub" for this episode, we stay on the
 *   SAME provider and serve "sub" instead (flagged as `audioFallback: true`
 *   with `currentLang` set to whatever actually played).
 *
 * @returns {Promise<(object & { requestedProvider: string, switchedProvider: boolean, audioFallback?: boolean })|null>}
 */
export async function streamWithFallback(anilistId, providerName, lang, epNum) {
  const requested = getProvider(providerName);
  if (!requested) return null;

  const direct = await fetchFromProvider(requested, anilistId, lang, epNum);
  if (direct) return { ...direct, requestedProvider: providerName, switchedProvider: false };

  // Same-provider other-language fallback — stay on the SAME server, just
  // serve whatever audio it has for this episode instead of the requested
  // track. UI shows `audioFallback: true` + corrects the audio label.
  // (KotoPlay carries only sub/dub — other codes fall back to "sub".)
  const otherLang = lang === "sub" ? "dub" : "sub";
  const sameProviderOtherLang = await fetchFromProvider(requested, anilistId, otherLang, epNum);
  if (sameProviderOtherLang) {
    return {
      ...sameProviderOtherLang,
      requestedProvider: providerName,
      switchedProvider: false,
      audioFallback: true,
    };
  }

  // NO cross-provider fallback — respect the user's server choice.
  // If the requested provider can't serve this episode, return null and let
  // the UI show "Stream Unavailable" with a "Switch Server" prompt.
  return null;
}

/**
 * Real audio-track list for one provider + episode — used by the UI's
 * Audio picker so it only ever shows tracks that actually exist instead of
 * a hardcoded "Japanese / English" pair.
 */
export async function getAudioOptions(providerName, anilistId, epNum) {
  const p = getProvider(providerName);
  if (!p?.getAudioOptions) return [];
  try {
    return (await p.getAudioOptions(anilistId, Number(epNum))) ?? [];
  } catch {
    return [];
  }
}

/**
 * Find the first provider (in fallback order, current provider preferred)
 * whose real audio-option list contains `code` — used when the user picks
 * a language the current server doesn't have, so the UI can jump straight
 * to a server that does instead of guessing and failing.
 */
export async function findProviderForAudio(anilistId, epNum, code, preferredProvider) {
  const order = [preferredProvider, ...FALLBACK_ORDER.filter((n) => n !== preferredProvider)].filter(Boolean);
  for (const name of order) {
    const options = await getAudioOptions(name, anilistId, epNum);
    if (options.some((o) => o.code === code)) return name;
  }
  return null;
}
