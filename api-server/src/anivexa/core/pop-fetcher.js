// Shared /pop fetcher — single cache, single round-trip per episode.
//
// The /pop endpoint returns pre-checked stream URLs for every provider+audio
// combination the API knows about. Each provider module reads its own entry
// out of the response — no more per-provider probing or URL construction.
//
// URL: GET {EMBED_API_URL}/api/stream/anix.at/{anilistId}/{epNum}/pop
//
// Response shape:
//   {
//     "servers": [
//       { "provider": "default", "urls": { "sub": "...", "dub": "..." } },
//       { "provider": "vs",      "urls": { "sub": "...", "dub": "..." } },
//       { "provider": "am",      "urls": { "sub": "...", "dub": "...", "hsub": "..." } },
//       { "provider": "re",      "urls": { "sub": "https://flixcloud.cc/...", "dub": "..." } },
//       ...
//     ]
//   }
//
// The URLs already include the env-baked host — changing EMBED_API_URL on our
// backend changes BOTH the /pop call URL AND the URLs that /pop returns
// (because the pop API uses its own host when constructing them).
//
// The /pop endpoint has a built-in audio checker — it only lists URLs for
// audio tracks that actually exist. No need for us to probe separately.

const EMBED_API_URL = (process.env.EMBED_API_URL || "https://animani58hggktstisruarusrusrirustis.onrender.com")
  .replace(/\/+$/, "");

// ONE shared cache across all providers — fetching /pop for an episode once
// serves every provider's lookup.
const POP_CACHE = new Map(); // key → { data, expires }
const POP_TTL   = 10 * 60 * 1000; // 10 min for successful responses
const POP_ERR   = 60 * 1000;       // 1 min for failed responses (so a transient
                                   // 5xx doesn't poison the cache for 10 min)

/**
 * Fetch the /pop response for a given episode. Cached for 10 minutes on
 * success, 1 minute on failure. Returns null on any error so callers can
 * fall back to their own env-constructed URL.
 *
 * @param {string|number} anilistId
 * @param {string|number} epNum
 * @returns {Promise<object|null>} The parsed /pop response, or null.
 */
export async function fetchPop(anilistId, epNum) {
  const key   = `${anilistId}:${epNum}`;
  const now   = Date.now();
  const cache = POP_CACHE.get(key);
  if (cache && now < cache.expires) return cache.data;

  const url = `${EMBED_API_URL}/api/stream/anix.at/${anilistId}/${epNum}/pop`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) {
      POP_CACHE.set(key, { data: null, expires: now + POP_ERR });
      return null;
    }
    const data = await res.json();
    POP_CACHE.set(key, { data, expires: now + POP_TTL });
    return data;
  } catch {
    POP_CACHE.set(key, { data: null, expires: now + POP_ERR });
    return null;
  }
}

/**
 * Look up a specific provider's entry in the /pop response.
 *
 * @param {string|number} anilistId
 * @param {string|number} epNum
 * @param {string} providerId  e.g. "default", "vs", "am", "re"
 * @returns {Promise<object|null>}  The server entry ({ provider, name, urls })
 *                                   or null if /pop is down or has no entry.
 */
export async function getPopEntry(anilistId, epNum, providerId) {
  const pop = await fetchPop(anilistId, epNum);
  if (!pop?.servers) return null;
  return pop.servers.find((s) => s.provider === providerId) ?? null;
}

// ── Pop wrapper → real embed URL ─────────────────────────────────────────────
// The /pop entry's urls point at the pop API's own wrapper PAGES (an HTML
// shell with an <iframe> to the real player). Embedding the wrapper directly
// would (a) leak the pop host to the client and (b) lose our /anichi.to
// relay's ad-free referrer treatment. So we fetch the wrapper server-side
// ONCE (cached), regex out the inner iframe src, and hand THAT to the
// stream handler — it then routes through the relay like every other
// megaplay-family embed. Metadata fetch only: zero video bytes proxied.
const EMBED_CACHE = new Map(); // wrapperUrl → { url, expires }
const EMBED_TTL   = 10 * 60_000;

/**
 * Resolve the REAL player embed URL behind a /pop wrapper URL.
 * Cached 10 minutes. Returns null on any failure.
 *
 * @param {string} wrapperUrl  e.g. https://host/api/stream/anix.at/21/1/sub?p=vw
 * @returns {Promise<string|null>}  e.g. https://vidwish.live/stream/s-2/2142/sub
 */
export async function extractPopEmbed(wrapperUrl) {
  const now  = Date.now();
  const hit  = EMBED_CACHE.get(wrapperUrl);
  if (hit && now < hit.expires) return hit.url;

  let url = null;
  try {
    const res = await fetch(wrapperUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      },
    });
    if (res.ok) {
      const html = await res.text();
      url = html.match(/<iframe\b[^>]*src="(https?:\/\/[^"]+)"/i)?.[1] ?? null;
    }
  } catch {
    url = null;
  }
  EMBED_CACHE.set(wrapperUrl, { url, expires: now + EMBED_TTL });
  return url;
}

// Exported for tests / debugging
export const POP_EMBED_API_URL = EMBED_API_URL;
