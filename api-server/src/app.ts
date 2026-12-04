import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import path from "node:path";
import fs from "node:fs";
import router from "./routes";
import { logger } from "./lib/logger";
import { IMP_BIN } from "./anivexa/core/imp-bin.js";
import { animedekhoTestHtml } from "./testpages/animedekho";
import { abyssTestHtml } from "./testpages/abyss";

const app: Express = express();

// ── Security headers ──────────────────────────────────────────────────────────
// Hide server tech, prevent clickjacking, enforce HTTPS, block MIME sniffing.
// These run BEFORE any route handler so every response gets them.
app.disable("x-powered-by"); // Never send X-Powered-By: Express
app.use((req: Request, res: Response, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer"); // Never leak referrer to upstream
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // HSTS only meaningful over HTTPS
  if (req.headers["x-forwarded-proto"] === "https" || req.protocol === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// ── CORS ────────────────────────────────────────────────────────────────────
// In production (Docker / Render / Railway), set WEB_DOMAIN to your frontend
// domain (e.g. "https://stream-api.streams-anex.net") so CORS is locked down
// to just your site. In dev, fall back to wildcard CORS so Vite (port 3000)
// can hit the API (port 8080) without config.
const webDomain = process.env.WEB_DOMAIN;
if (webDomain) {
  app.use(cors({ origin: webDomain, credentials: true }));
  logger.info({ webDomain }, "CORS locked to WEB_DOMAIN");
} else {
  app.use(cors());
  logger.info("CORS open (dev mode — set WEB_DOMAIN in production)");
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser()); // community comments session cookie (anistream_cm)

app.use("/api", router);

// ── /koto.to — stream relay page (ad-skip via whitelisted-domain referrer) ──
//
// KOTO VERSION: the relay path is literally "/koto.to" (replacing the old
// /anichi.to path). Megaplay's CDN skips ads when the embed request's
// Referer points at a whitelisted brand domain, so this page's PATH carries
// "koto.to" plus the stream handler's ?r=<megaplay-brand> marker: it renders
// the real player inside <iframe referrerpolicy="unsafe-url">, which forwards
// THIS page's full URL (…/koto.to?u=…&r=…) as the Referer to the upstream
// CDN — a referrer the megaplay player treats as a whitelisted partner, so
// the KotoPlay embeds play ad-free.
//
// The watch page embeds this relay as a same-origin iframe — koto.to
// never shows in the browser's address bar.
//
// The ?u= parameter accepts the plain URL or its base64 form (the stream
// handler always sends base64). Only known embed hosts are accepted so this
// can't be abused as an open framing service.
const RELAY_ALLOWED_HOSTS = [
  /^megaplay(-[\w-]+)?\.buzz$/i, // Megaplay player + its CDN mirrors
  /^vidwish\.live$/i,            // VidWish (Megaplay family)
  /^mewstream\.buzz$/i,          // Megaplay HLS CDN
  /^watching\.onl$/i,            // Megaplay alternate CDN
];

function relayHostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return RELAY_ALLOWED_HOSTS.some((re) => re.test(h));
}

app.get("/koto.to", (req: Request, res: Response) => {
  const raw = typeof req.query.u === "string" ? req.query.u : "";
  let target = "";
  try {
    const decoded = /^https?:\/\//i.test(raw)
      ? raw
      : Buffer.from(raw, "base64").toString("utf8");
    if (/^https?:\/\//i.test(decoded)) {
      const { hostname } = new URL(decoded);
      if (relayHostAllowed(hostname)) target = decoded;
    }
  } catch {
    target = "";
  }

  if (!target) {
    res.status(400).send("Invalid relay target");
    return;
  }

  // unsafe-url overrides the global no-referrer policy for this response so
  // the inner iframe's request carries the full relay URL as its Referer.
  res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Referrer-Policy", "unsafe-url")
    .set("Cache-Control", "no-store")
    .send(
      `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;overflow:hidden;background:#000}
iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
</style>
</head><body>
<iframe src="${target.replace(/"/g, "&quot;")}" referrerpolicy="unsafe-url"
  allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
  allowfullscreen></iframe>
</body></html>`,
    );
});

// ── /animedekho — AnimeDekho (Lime / HINDI server) sandbox relay ────────────
//
// The Lime server's ravok.buzz embeds carry a popunder ad script that only
// loads when the page's referrer does NOT contain the keyword it checks for.
// This relay page's PATH contains "animedekho" (the keyword), and it renders
// the real player inside a sandboxed iframe (no allow-popups → popups are
// impossible even if the script did load). The requested audio language rides
// along as &a= and is post-messaged to ravok's own audioLanguage bridge
// (Hindi first — the site's core dub), applying the user's explicit choice
// (sub→jpn, dub→eng, hin/tam/tel/… as-is).
//
// The ?u= parameter accepts the plain URL or base64 (same as /koto.to).
// Only ravok.buzz is accepted so this can't be an open framing service.
app.get("/animedekho", (req: Request, res: Response) => {
  const raw = typeof req.query.u === "string" ? req.query.u : "";
  const audio = typeof req.query.a === "string" ? req.query.a.replace(/[^a-z]/gi, "").slice(0, 8) : "";
  let target = "";
  try {
    const decoded = /^https?:\/\//i.test(raw)
      ? raw
      : Buffer.from(raw, "base64").toString("utf8");
    if (/^https?:\/\//i.test(decoded)) {
      const { hostname } = new URL(decoded);
      if (/^ravok\.buzz$/i.test(hostname)) target = decoded;
    }
  } catch {
    target = "";
  }

  if (!target) {
    res.status(400).send("Invalid relay target (ravok.buzz only)");
    return;
  }

  // our codes → ravok language codes (default Hindi — the site's core dub)
  const ravokLang = /^[a-z]{3}$/.test(audio) ? audio : "hin";

  res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Referrer-Policy", "unsafe-url")
    .set("Cache-Control", "no-store")
    .send(
      `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;overflow:hidden;background:#000}
iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
</style>
<script>
(function () {
  var lang = ${JSON.stringify(ravokLang)};
  function send() {
    var f = document.querySelector("iframe");
    if (f && f.contentWindow) {
      try { f.contentWindow.postMessage({ audioLanguage: lang }, "*"); } catch (e) {}
    }
  }
  // Re-send during player boot: ravok's handler stores UserDefLang in
  // localStorage even before the player initializes, then applies it when
  // the audio tracks attach; after the first live switch its listener
  // removes itself, so extra messages are ignored harmlessly.
  var n = 0;
  var t = setInterval(function () { send(); if (++n > 40) clearInterval(t); }, 500);
  window.addEventListener("load", send);
})();
</script>
</head><body>
<iframe src="${target.replace(/"/g, "&quot;")}" referrerpolicy="unsafe-url"
  sandbox="allow-scripts allow-same-origin allow-orientation-lock"
  allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
  allowfullscreen></iframe>
</body></html>`,
    );
});

// ── /abyss — abyssplayer.com ad-free relay (page shim, NOT a video proxy) ──
//
// abyssplayer.com refuses to play under a sandbox: its overlay click handler
// requires window.open(popunderUrl) to return a live window (it checks
// open.closed 50 ms later) and after two failed attempts KILLS jwplayer with
// the "AdBlock/Sandbox … prevents the player from functioning" message.
// Granting allow-popups would make playback work — by letting the real ad
// tab escape, which is exactly what we must prevent.
//
// THE FIX (design proven live in the /test/abyss lab): serve the abyss page
// HTML from OUR origin with a shim injected BEFORE any of its own scripts:
//   • window.open is replaced by a fake that returns a never-closed dummy
//     window — the ad check passes, jwplayer().play() fires, and NO real
//     popup ever opens. The fake's toString() spoofs the native string so
//     the page's anti-tamper sniff (isUseExtension) stays calm — if that
//     ever trips, its fallback is a synthetic <a target="_blank">.click()
//     which we ALSO neutralize (capture-phase listener + the outer sandbox).
//   • <base href="https://abyssplayer.com/"> keeps every relative resource
//     on the real site. The player decrypts its video fully client-side
//     (the encrypted `datas` blob) and streams the storage.googleapis.com
//     mp4 DIRECTLY from the browser — our server only relays the small HTML
//     page itself: zero video bytes proxied, no Cloudflare Workers.
//   • cross-origin service-worker registrations (which would reject from
//     our origin) are stubbed out.
//
// Embed this route in a sandbox="allow-scripts allow-same-origin" iframe
// (the /test/abyss lab does exactly that). allow-same-origin is REQUIRED:
// the page's frame-buster guard reads top.location in the same inline block
// that attaches its overlay handlers — without it the whole script throws
// and clicking the overlay does nothing at all.
const ABYSS_SHIM = `
<script>
(function () {
  var fakeWin = {
    closed: false, opener: null, name: "", length: 0,
    focus: function () {}, blur: function () {}, close: function () {},
    postMessage: function () {}, moveTo: function () {}, resizeTo: function () {},
    location: { href: "about:blank", assign: function () {}, replace: function () {} },
    document: { write: function () {} }
  };
  var NAT = "function open() { [native code] }";
  function fakeOpen() { return fakeWin; }
  try {
    fakeOpen.toString = function () { return NAT; };
    fakeOpen.toString.toString = function () { return "function toString() { [native code] }"; };
  } catch (e) {}
  try {
    Object.defineProperty(window, "open", { value: fakeOpen, writable: true, configurable: true });
  } catch (e) { window.open = fakeOpen; }
  document.addEventListener("click", function (ev) {
    try {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[target="_blank"]') : null;
      if (a) { ev.preventDefault(); ev.stopPropagation(); }
    } catch (e) {}
  }, true);
  // NOTE: no serviceWorker stub. The player registers its video-serving SW
  // from a cross-origin path (resolves against the <base> to abyssplayer.com)
  // — the browser itself rejects that with a SecurityError, and the player's
  // own catch handler then falls back to DIRECT storage.googleapis.com video
  // URLs (verified live). Stubbing the registration to "success" would make
  // the player pick SW mode (video src "/#…"), which nothing serves from our
  // origin — that was the infinite-loader bug.
})();
</script>`;

// Shared renderer for the abyss relay (fetch → inject shim → serve).
async function serveAbyssRelay(target: string, res: Response): Promise<void> {

  // Fetch the real page server-side (Cloudflare-safe: curl-impersonate-chrome
  // bare binary — the same transport every other CF-fronted provider uses).
  let html = "";
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      IMP_BIN,
      [
        "--silent", "--show-error", "--max-time", "20", "-L",
        "-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "-H", "Accept-Language: en-US,en;q=0.5",
        target,
      ],
      { timeout: 25_000, maxBuffer: 20 * 1024 * 1024 },
    );
    html = stdout;
  } catch {
    html = "";
  }
  if (!html || !/<script/i.test(html)) {
    res.status(502).send("Abyss relay: upstream page unavailable");
    return;
  }

  // Inject <base> + shim as the very first children of <head> so they run
  // before ANY of the page's own inline scripts.
  const injected = `<base href="https://abyssplayer.com/">\n${ABYSS_SHIM}\n`;
  let out: string;
  if (/<head[^>]*>/i.test(html)) {
    out = html.replace(/<head[^>]*>/i, (m) => `${m}\n${injected}`);
  } else if (/<html[^>]*>/i.test(html)) {
    out = html.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${injected}</head>`);
  } else {
    out = `<!DOCTYPE html><head>${injected}</head>${html}`;
  }

  res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Cache-Control", "no-store")
    .set("Referrer-Policy", "no-referrer")
    .set("X-Frame-Options", "SAMEORIGIN")
    .send(out);
}

// Route 1 — /{slug}?abyss — the CANONICAL form.
//
// The abyss player extracts its video slug from document.location.href with
//   /^https?:\/\/[^\/]+\/([a-zA-Z0-9_-]{7,17})(?:\?.*)?\/?$/
// i.e. the page URL must be a SINGLE path segment (optionally with a query
// string). Serving the relay at /abyss?u=… broke that — the player showed
// "Slug is not found" and sat in its loader forever. So the relay serves at
// /{slug}?abyss=1: slug-shaped for the player, and the ?abyss marker keeps
// it clear of the SPA's real single-segment routes (/settings, /search…),
// which fall through untouched.
app.get("/:slug", async (req: Request, res: Response, next: NextFunction) => {
  const slug = String(req.params.slug || "");
  if (!("abyss" in req.query) || !/^[a-zA-Z0-9_-]{7,17}$/.test(slug)) {
    return next(); // not an abyss relay URL → SPA catch-all handles it
  }
  await serveAbyssRelay(`https://abyssplayer.com/${slug}`, res);
});

// Route 2 — /abyss?u=… — legacy query form; redirects to the slug form so
// old embeds keep working (and land on a URL the player accepts).
app.get("/abyss", (req: Request, res: Response) => {
  const raw = typeof req.query.u === "string" ? req.query.u : "";
  let slug = "";
  try {
    const decoded = /^https?:\/\//i.test(raw)
      ? raw
      : Buffer.from(raw, "base64").toString("utf8");
    slug = decoded.match(/^https:\/\/abyssplayer\.com\/([A-Za-z0-9_-]+)/i)?.[1] ?? "";
  } catch {
    slug = "";
  }
  if (!slug || !/^[a-zA-Z0-9_-]{7,17}$/.test(slug)) {
    res.status(400).send("Invalid relay target (abyssplayer.com only)");
    return;
  }
  res.redirect(302, `/${slug}?abyss=1`);
});

// ── /test/* — TEST LAB pages (self-contained HTML, no build step) ────────
// Mounted BEFORE the static/SPA catch-all so they win over index.html.
// These are verification tools for the user — nothing here is production.
app.get("/test/animedekho", (_req: Request, res: Response) => {
  res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Cache-Control", "no-store")
    // strict-origin-when-cross-origin = browser default: variant C on the
    // page then behaves like a normal cross-origin embed (origin-only
    // referrer → ravok's ad script loads → sandbox must block it).
    .set("Referrer-Policy", "strict-origin-when-cross-origin")
    .send(animedekhoTestHtml);
});

app.get("/test/abyss", (_req: Request, res: Response) => {
  res
    .status(200)
    .set("Content-Type", "text/html; charset=utf-8")
    .set("Cache-Control", "no-store")
    .set("Referrer-Policy", "strict-origin-when-cross-origin")
    .send(abyssTestHtml);
});

// ── Static frontend serving (production / Docker) ───────────────────────────
// When STATIC_DIR is set (Docker build bakes the frontend into /app/public),
// Express serves the built Vite assets and falls back to index.html for any
// non-/api route — standard SPA hosting setup. In dev, STATIC_DIR is unset
// and Vite handles frontend serving on its own port.
const staticDir = process.env.STATIC_DIR;
if (staticDir && fs.existsSync(staticDir)) {
  logger.info({ staticDir }, "Serving static frontend");

  // Serve static assets (JS, CSS, images, fonts) with long cache headers
  app.use(
    express.static(staticDir, {
      maxAge: "1y",
      immutable: true,
      index: false, // don't serve index.html for "/" — we handle it below
    }),
  );

  // SPA catch-all: any non-/api route serves index.html so client-side
  // routing (wouter) handles deep links like /watch/123/456.
  // index.html is served with `no-cache` so the browser ALWAYS fetches a
  // fresh copy — this guarantees new deploys are picked up immediately
  // instead of showing stale skeletons from a cached old bundle URL.

  // RUNTIME NAV-MODE INJECTION (2026-10-21): VITE_NAV_PRELOAD is baked at
  // BUILD time, but a Docker build never sees dashboard env vars — which is
  // why setting VITE_NAV_PRELOAD=false in Render changed nothing (user
  // report: "still progress bar"). The server therefore reads the SAME var
  // at RUNTIME (dashboard env vars ARE visible to the running container)
  // and injects window.__NAV_PRELOAD__=false into the served index.html.
  // The frontend (nav-soul.tsx) gives the runtime flag priority over the
  // baked one. Set the env var + redeploy/restart — no rebuild semantics
  // to get wrong. Memoized: the file never changes mid-container-lifetime.
  const navPreloadRaw = String(
    process.env.NAV_PRELOAD ?? process.env.VITE_NAV_PRELOAD ?? "",
  ).trim().toLowerCase();
  const instantNav = ["false", "0", "off", "no"].includes(navPreloadRaw);
  let spaHtmlCache: string | null = null;
  const spaIndexHtml = (): string | null => {
    if (spaHtmlCache !== null) return spaHtmlCache;
    const indexHtml = path.join(staticDir, "index.html");
    if (!fs.existsSync(indexHtml)) return null;
    let html = fs.readFileSync(indexHtml, "utf8");
    if (instantNav) {
      html = html.replace(
        "<head>",
        '<head><script>window.__NAV_PRELOAD__=false;/* runtime NAV_PRELOAD env */</script>',
      );
    }
    spaHtmlCache = html;
    return html;
  };
  if (instantNav) {
    logger.info("Nav mode: INSTANT (runtime NAV_PRELOAD/VITE_NAV_PRELOAD is falsy)");
  }

  app.get("*splat", (_req: Request, res: Response) => {
    const html = spaIndexHtml();
    if (html !== null) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.send(html);
    } else {
      res.status(404).send("Not found");
    }
  });
}

export default app;
