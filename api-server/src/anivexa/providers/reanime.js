// ReAnime provider — direct flixcloud.cc iframe URLs (ad-free: no relay
// needed, the stream handler hands the raw URL to the browser).
//
// Self-contained: no external embed API. Resolution:
//   GET https://reanime.to/api/flix/{anilistId}/{epNum}
//     → { success, servers: [ { serverName, dataLink, dataType, … } ] }
//
// AVAILABILITY HINT (fixes "always shows English + Japanese"):
//   The servers list carries a `dataType` field per entry — "sub" and/or "dub".
//   Anime with an English dub have BOTH entries (e.g. One Piece); sub-only
//   anime only have "sub" entries (e.g. 206949). We used to fabricate a dub
//   URL (v=1 → a=1) whenever ANY link existed, which made the audio picker
//   claim "English" for sub-only anime. Now dub is only reported when the API
//   itself lists a dub entry.
//
//   sub = first sub entry's dataLink (…/e/{hash}?v=1), used as-is
//   dub = same base with v=1 → a=1 — the API's own dub entries reuse the
//         sub link, so we build the player URL ourselves (only when a
//         dub entry exists)
//
// FETCH STRATEGY CHAIN (why this file looks busier than the others):
//   reanime.to sits behind Cloudflare bot detection that 403-challenges
//   server-side clients depending on TLS fingerprint AND egress IP
//   reputation. The recipe below was reverse-engineered from a deployed
//   API (aniapi2.0) that serves reanime from RENDER successfully — the
//   live ground truth for "what Cloudflare actually lets through":
//     • curl-impersonate-chrome BARE binary — the trick. NOT the
//       curl_chrome116 wrapper: the wrapper applies the full 2023-era
//       Chrome-116 disguise (cipher list + sec-ch-ua "Chromium;v=116" +
//       Sec-Fetch navigation headers), and that combo is now blacklisted
//       as known-automation (verified live: wrapper → "Just a moment…"
//       403, bare binary → 200 + JSON, same host, same minute). The bare
//       binary keeps BoringSSL's Chrome-family ClientHello but default
//       cipher order, and we add only THREE modest headers (UA Chrome/120,
//       Referer https://reanime.to/, Accept application/json). THAT passes
//       — proven on Render (aniapi2.0 deployment) AND on Alibaba-HK
//       egress. Tried FIRST because it's the only transport verified on
//       BOTH clean and datacenter IPs.
//     • curl binary (OpenSSL ClientHello) — passes from clean egress IPs
//       (Alibaba HK: 6/6 OK); challenged from datacenter IPs.
//     • wget binary (GnuTLS ClientHello) — different fingerprint, sometimes
//       passes where curl is challenged.
//     • Node fetch/undici (OpenSSL) — challenged from most datacenter IPs,
//       harmless to try near the end.
//     • Relay (REANIME_RELAY_ORIGIN env, or the baked default below) — a
//       second deployment of this same app whose egress CAN reach
//       reanime.to. Kept as the LAST-resort deep fallback only: with the
//       bare-binary recipe above, Render should never need it. If the
//       direct transports all fail, the provider calls the relay's
//       /api/anime/reanime-raw/:id/:ep endpoint and self-heals.
//   Whichever transport the local Cloudflare edge tolerates wins — first
//   success short-circuits the chain, and the winning strategy is remembered
//   (per process) so subsequent calls try it first. Every attempt logs WHY
//   it failed so server logs tell the story. The /api/anime/reanime-probe
//   endpoint runs the whole chain on demand for remote diagnosis.
//
// Negative results (all strategies failed) cache for 60s only — a blip
// shouldn't blank the Date server for 10 minutes. Success caches 10 min.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { json } from "../core/new-provider-utils.js";
import { IMP_BIN } from "../core/imp-bin.js";

const execFileAsync = promisify(execFile);

const REANIME = "https://reanime.to";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const CACHE_TTL = 10 * 60_000;      // success: 10 minutes
const NEG_CACHE_TTL = 60_000;       // failure:  1 minute (self-heals fast)
const cache = new Map(); // `${anilistId}:${ep}` → { links, expires }

const CLIENT_HEADERS = {
  "user-agent": UA,
  accept: "application/json",
  "accept-language": "en-US,en;q=0.9",
};

// ── Strategy 0: curl-impersonate-chrome BARE binary (the Render recipe) ────
// The Docker image ships /usr/local/bin/curl-impersonate-chrome (3.3MB
// static binary linked against patched BoringSSL, installed in the runtime
// stage). We call the BINARY DIRECTLY with minimal flags — NOT through the
// curl_chrome116 wrapper (also installed, kept only as a spare). The
// wrapper's full Chrome-116 disguise is a KNOWN fingerprint that
// Cloudflare challenges (verified: wrapper → "Just a moment…" 403 while
// this bare call → 200 + JSON from the same host in the same minute).
// Header set is deliberately modest — exactly the set proven by a
// production Render deployment: UA Chrome/120 + Referer + Accept JSON.
// Do NOT "improve" it with sec-ch-ua / Sec-Fetch headers — that's the
// wrapper's tell, and the bare combo is the one that passes.
// If the binary is absent (local dev without it) execFile fails with
// ENOENT instantly and the chain falls through — zero risk.
const IMP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
async function tryCurlImpersonate(url) {
  const { stdout } = await execFileAsync(
    IMP_BIN,
    [
      "--silent", "--show-error", "--fail",
      "--max-time", "12",
      "-A", IMP_UA,
      "-H", "Referer: https://reanime.to/",
      "-H", "Accept: application/json",
      url,
    ],
    { timeout: 15_000, maxBuffer: 5 * 1024 * 1024 },
  );
  return stdout;
}

// ── Strategy 1: curl binary ─────────────────────────────────────────────────
async function tryCurl(url) {
  const { stdout } = await execFileAsync(
    "curl",
    ["-s", "--max-time", "12", "-A", UA, "-H", "accept: application/json", url],
    { timeout: 15_000, maxBuffer: 5 * 1024 * 1024 },
  );
  return stdout;
}

// ── Strategy 2: wget binary (GnuTLS — different TLS fingerprint) ────────────
async function tryWget(url) {
  const { stdout } = await execFileAsync(
    "wget",
    [
      "-q", "-O", "-", "--timeout=12", "--tries=1",
      `--user-agent=${UA}`, "--header=accept: application/json",
      url,
    ],
    { timeout: 15_000, maxBuffer: 5 * 1024 * 1024 },
  );
  return stdout;
}

// ── Strategy 3: Node fetch (undici) ─────────────────────────────────────────────
async function tryNodeFetch(url) {
  const r = await fetch(url, { headers: CLIENT_HEADERS, signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

// ── Strategy 4: relay through another deployment of this app ─────────────────
// REANIME_RELAY_ORIGIN (env) = e.g. "https://host.example.com" — a host whose
// egress reaches reanime.to. When the env var is unset we fall back to the
// baked default below so Render works with ZERO dashboard configuration.
//
// WHY THE DEFAULT IS OBFUSCATED: this repo is PUBLIC. The default relay is
// the author's Alibaba-HK gateway; storing it as plaintext would let anyone
// grep the repo, find the origin, and hammer it (it resolves reanime links
// on the owner's FC quota). A simple NOT-mask keeps it out of casual greps;
// it is NOT real security (neither is the x-session-id gateway header — see
// routes/index.ts for the endpoint-hiding philosophy). Real protection: the
// endpoint only resolves reanime links, is loop-guarded, and returns 502
// when the backend is asleep. Override with REANIME_RELAY_ORIGIN env anyway.
//
// Unlike the strategies above it returns ALREADY-RESOLVED links
// ({sub, dub}) — the remote host ran the same chain and hands back the
// result — so it bypasses parseServers entirely (and its ?v=1→?a=1 dub
// derivation, which would corrupt an already-resolved dub link). The hop
// header stops relay chains (A→B→C…) dead: the raw endpoint refuses to
// relay a request that is itself a relay.
const DEFAULT_RELAY_ORIGIN = (() => {
  try {
    // NOT-masked (XOR every byte with 0x5A) — keeps casual repo greps away.
    const m =
      "322e2e2a296075752d29773f3f3f7738393b77393e3977323e2b30313038323b35743934773235343d3135343d772c2a39743c393b2a2a74282f34";
    let s = "";
    for (let i = 0; i < m.length; i += 2) {
      s += String.fromCharCode(parseInt(m.slice(i, i + 2), 16) ^ 0x5a);
    }
    return s;
  } catch {
    return "";
  }
})();
async function tryRelay(url) {
  const relay = process.env.REANIME_RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN;
  if (!relay) throw new Error("REANIME_RELAY_ORIGIN not configured");
  const m = url.match(/\/api\/flix\/(\d+)\/(\d+)$/);
  if (!m) throw new Error("unrelayable url");
  const r = await fetch(
    `${relay.replace(/\/$/, "")}/api/anime/reanime-raw/${m[1]}/${m[2]}`,
    {
      headers: {
        ...CLIENT_HEADERS,
        "x-anistream-client": "1",
        "x-anistream-relay-hop": "1",
        // Alibaba FC gateways (fcapp.run) reject requests without a session
        // affinity header — any stable value passes, it is not an auth token.
        "x-session-id": "anistream-reanime-relay",
      },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!r.ok) throw new Error(`relay HTTP ${r.status}`);
  const data = await r.json().catch(() => null);
  if (!data?.links?.sub && !data?.links?.dub) throw new Error("relay returned no links");
  return data.links;
}

const STRATEGIES = [
  { name: "chrome-impersonate", fn: tryCurlImpersonate, links: false },
  { name: "curl",             fn: tryCurl,           links: false },
  { name: "wget",             fn: tryWget,           links: false },
  { name: "node-fetch",       fn: tryNodeFetch,      links: false },
  { name: "relay",            fn: tryRelay,          links: true },
];

// ── Winner memory ────────────────────────────────────────────────────────────
// After any strategy succeeds we remember its name for the life of the
// process and try it FIRST on every later call. Expected steady state on
// BOTH Render and clean-egress hosts: chrome-impersonate wins and stays
// first. Set to null when the environment flips (all strategies fail) so
// the full chain re-runs on the next call instead of hammering a dead
// winner.
let lastWinner = null;

// Parse the flix API payload into { sub, dub } links (or null when the
// payload isn't the JSON we expect — e.g. a Cloudflare challenge page).
function parseServers(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  const servers = Array.isArray(data?.servers) ? data.servers : [];
  const subEntry = servers.find((s) => s?.dataType === "sub" && typeof s.dataLink === "string");
  const dubEntry = servers.find((s) => s?.dataType === "dub" && typeof s.dataLink === "string");
  const baseEntry = subEntry ?? dubEntry; // dub-only anime still resolve
  if (!baseEntry) return null;
  const base = baseEntry.dataLink;
  return {
    sub: subEntry ? base : null,
    dub: dubEntry
      ? base.includes("v=1")
        ? base.replace(/([?&])v=1/, "$1a=1")
        : base + (base.includes("?") ? "&" : "?") + "a=1"
      : null,
  };
}

// Run the full strategy chain. Returns links or null; never throws.
// opts.probe     — collect per-strategy diagnostics, bypass the cache.
// opts.noRelay   — skip the relay strategy (used when THIS request is itself
//                  a relay hop from another deployment: serve with direct
//                  strategies only — loop-proof while still serving).
async function fetchFlix(anilistId, epNum, opts = {}) {
  const { probe = false, noRelay = false } = opts;
  const key = `${anilistId}:${epNum}`;
  if (!probe) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.links;
  }

  const url = `${REANIME}/api/flix/${anilistId}/${epNum}`;
  const attempts = [];
  let links = null;

  // Winner-first ordering: if a strategy won earlier in this process, try
  // it FIRST (on Render that's the relay after the first request; on clean
  // egress hosts it's curl from the very start). Falls back to the static
  // order above when nothing has won yet or the winner died (lastWinner is
  // reset on a full-chain failure).
  const order =
    lastWinner && !opts.forceOrder
      ? [
          STRATEGIES.find((s) => s.name === lastWinner),
          ...STRATEGIES.filter((s) => s.name !== lastWinner),
        ].filter(Boolean)
      : STRATEGIES;

  for (const s of order) {
    if (noRelay && s.links) continue; // relay hop in → direct strategies out only
    const t0 = Date.now();
    try {
      if (s.links) {
        // Relay strategies hand back resolved links directly.
        links = await s.fn(url);
        if (links) {
          attempts.push({ strategy: s.name, ok: true, ms: Date.now() - t0 });
          break; // first success wins
        }
        attempts.push({ strategy: s.name, ok: false, ms: Date.now() - t0, reason: "no links" });
      } else {
        const raw = await s.fn(url);
        const parsed = parseServers(raw);
        if (parsed) {
          links = parsed;
          attempts.push({ strategy: s.name, ok: true, ms: Date.now() - t0 });
          break; // first success wins
        }
        // Got a response but it wasn't the flix JSON (Cloudflare challenge etc.)
        attempts.push({
          strategy: s.name, ok: false, ms: Date.now() - t0,
          reason: "non-json/challenged response", sample: String(raw).slice(0, 80),
        });
      }
    } catch (e) {
      attempts.push({
        strategy: s.name, ok: false, ms: Date.now() - t0,
        reason: e?.code || e?.name || "error", detail: String(e?.message || e).slice(0, 120),
      });
    }
  }

  if (!probe) {
    if (links) {
      lastWinner = attempts.at(-1)?.strategy ?? lastWinner;
      console.log(`[reanime] ${key} resolved via ${attempts.at(-1)?.strategy} (${attempts.at(-1)?.ms}ms)`);
      cache.set(key, { links, expires: Date.now() + CACHE_TTL });
    } else {
      lastWinner = null; // environment flipped — full chain re-runs next call
      console.warn(`[reanime] ${key} ALL strategies failed:`, JSON.stringify(attempts));
      cache.set(key, { links: null, expires: Date.now() + NEG_CACHE_TTL });
    }
  }

  return probe ? { links, attempts } : links;
}

async function handleWatch(anilistId, audio, epNum) {
  const links = await fetchFlix(anilistId, epNum);
  const url = links?.[audio] ?? null;

  if (!url) {
    // No flixcloud link for this episode+audio → "Stream Unavailable"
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
    streams: [{
      url,
      type: "embed",
      server: `ReAnime-${audio}`,
      isActive: true,
    }],
  });
}

// Real per-episode sub/dub availability — resolves the flix links
// (cached 10 min). Labels hardcoded per the spec:
//   sub → "Japanese", dub → "English"
export async function getAudioOptions(anilistId, epNum) {
  const links = await fetchFlix(anilistId, epNum);
  const out = [];
  if (links?.sub) out.push({ code: "sub", label: "Japanese" });
  if (links?.dub) out.push({ code: "dub", label: "English" });
  return out;
}

// Live strategy-chain diagnostics for the /api/anime/reanime-probe route —
// reports exactly which transport works from THIS host. `noRelay` skips the
// relay strategy (loop guard for relayed requests).
export async function probeStrategies(anilistId = "21", epNum = "1", opts = {}) {
  return fetchFlix(String(anilistId), String(epNum), { probe: true, noRelay: !!opts.noRelay });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS", "Access-Control-Allow-Headers": "*" } });
    }
    try {
      const m = url.pathname.match(/^\/watch\/reanime\/(\d+)\/(sub|dub)\/reanime-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },
};
