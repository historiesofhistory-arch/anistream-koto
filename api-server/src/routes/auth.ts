import { Router, type IRouter, type Request, type Response } from "express";
import { logger } from "../lib/logger";

/**
 * AniList OAuth2 — authorization code grant relay.
 *
 * Why this exists server-side at all (the frontend could use the implicit
 * grant): the client SECRET must never ship to the browser. The flow:
 *
 *   browser → GET /api/auth/anilist/start
 *              → 302 https://anilist.co/api/v2/oauth/authorize
 *                 ?client_id=…&redirect_uri=<origin>/api/auth/anilist/callback
 *                 &response_type=code
 *   user logs in on AniList, sees "Authorization Request", taps Authorize
 *   AniList → GET <origin>/api/auth/anilist/callback?code=…
 *              → server POSTs the code + secret to AniList's token endpoint
 *              → 302 <origin>/auth/anilist/callback#access_token=…&expires_in=…
 *   SPA route parses the URL fragment and stores the token client-side.
 *
 * The token rides in the URL FRAGMENT on the final hop — fragments are never
 * sent to any server (ours or a proxy's access log), unlike a query string.
 *
 * redirect_uri is derived from the request origin at runtime (x-forwarded-
 * host/proto or Host, https forced for non-localhost), so the same build
 * works on localhost, the preview domain, and any future custom domain —
 * or pin it exactly via ANILIST_REDIRECT_BASE.
 *
 * Env (loaded by scripts/run-anistream-api.sh from scripts/anilist-oauth.env):
 *   ANILIST_CLIENT_ID, ANILIST_CLIENT_SECRET   — your own anilist.co app
 *   ANILIST_REDIRECT_BASE (optional)           — pin the public origin
 */

const ANILIST_AUTHORIZE = "https://anilist.co/api/v2/oauth/authorize";
const ANILIST_TOKEN = "https://anilist.co/api/v2/oauth/token";
/** AniList's official "manual PIN" redirect — the pin flow's required value. */
const ANILIST_PIN_REDIRECT = "https://anilist.co/api/v2/oauth/pin";

const router: IRouter = Router();

/**
 * Public origin of the site as seen by the browser (proxy-aware).
 *
 * Optional env override: ANILIST_REDIRECT_BASE (e.g. https://my.site) wins
 * over derivation — useful when the proxy chain mangles Host/proto headers.
 *
 * The proxy chain is edge → Caddy(:81) → Next(:3000) → Express(:3100).
 * TLS terminates at the edge, so Caddy/Next often forward proto=http even
 * for https requests. Since every non-local host we serve is https-only
 * (preview domain / production), we force https for non-localhost hosts —
 * otherwise AniList would see a redirect_uri of http://… and reject it.
 */
function originFrom(req: Request): string {
  const envBase = (process.env.ANILIST_REDIRECT_BASE || "").trim();
  if (/^https?:\/\/[\w.-]+(:\d+)?$/i.test(envBase)) return envBase.replace(/\/+$/, "");

  const proto =
    String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() ||
    req.protocol ||
    "http";
  let host =
    String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim() ||
    req.get("host") ||
    "";
  // Sanity: host must be host[:port] — blocks scheme/path injection tricks.
  if (!/^[\w.-]+(:\d+)?$/.test(host)) host = req.get("host") || "";
  if (!host) return envBase || "http://localhost:3100";

  const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/.test(host);
  const safeProto = isLocal ? proto : "https";
  return `${safeProto}://${host}`;
}

/** Only allow simple printable tokens into a fragment we build. */
function fragSafe(v: string): string {
  return v.replace(/[^A-Za-z0-9_.~ -]/g, "").slice(0, 300);
}

// ── 1. Start — send the user to AniList's authorization page ───────────────
router.get("/auth/anilist/start", (req: Request, res: Response) => {
  const origin = originFrom(req);
  const clientId = process.env.ANILIST_CLIENT_ID;

  if (!clientId) {
    logger.error("AniList OAuth start without ANILIST_CLIENT_ID configured");
    res.redirect(
      302,
      `${origin}/auth/anilist/callback#error=${encodeURIComponent("not_configured")}`,
    );
    return;
  }

  const redirectUri = `${origin}/api/auth/anilist/callback`;
  const url =
    `${ANILIST_AUTHORIZE}?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&response_type=code`;

  logger.info({ origin }, "AniList OAuth start → authorize page");
  res.redirect(302, url);
});

// ── 1b. PIN start — AniList's manual flow for hosts that can't receive
// browser redirects (the sandbox's fcapp.run gateway rejects any navigation
// that lacks its injected x-session-id header, so AniList's 302 back to us
// dies at the edge with 400 InvalidArgument — forever). With the PIN flow
// the user authorizes on anilist.co, AniList DISPLAYS a PIN code on its own
// page, and the user pastes it into our site. No callback needed.
//
// NOTE: this requires the app's registered Redirect URI on anilist.co to be
// exactly https://anilist.co/api/v2/oauth/pin.
router.get("/auth/anilist/pin-start", (req: Request, res: Response) => {
  const clientId = process.env.ANILIST_CLIENT_ID;
  if (!clientId) {
    logger.error("AniList PIN start without ANILIST_CLIENT_ID configured");
    res.status(503).json({ error: "not_configured" });
    return;
  }
  const url =
    `${ANILIST_AUTHORIZE}?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(ANILIST_PIN_REDIRECT)}` +
    `&response_type=code`;
  logger.info("AniList PIN flow start → authorize page (pin redirect)");
  res.redirect(302, url);
});

// ── 1c. PIN exchange — swap the pasted PIN (an authorization code bound to
// the pin redirect) for an access token. Returns JSON directly to the SPA's
// fetch() — no redirects involved at any point in this flow.
router.post("/auth/anilist/pin", async (req: Request, res: Response) => {
  const pin =
    typeof (req.body as { pin?: unknown } | undefined)?.pin === "string"
      ? (req.body as { pin: string }).pin.trim()
      : "";

  // AniList PINs are authorization codes: long url-safe tokens.
  if (!/^[A-Za-z0-9_-]{8,512}$/.test(pin)) {
    res.status(400).json({ error: "bad_pin" });
    return;
  }

  const clientId = process.env.ANILIST_CLIENT_ID;
  const clientSecret = process.env.ANILIST_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    logger.error("AniList PIN exchange without client id/secret configured");
    res.status(503).json({ error: "not_configured" });
    return;
  }

  try {
    const resp = await fetch(ANILIST_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: ANILIST_PIN_REDIRECT,
        code: pin,
      }),
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      logger.warn(
        { status: resp.status, body: body.slice(0, 300) },
        "AniList PIN exchange failed",
      );
      res.status(400).json({ error: "exchange_failed" });
      return;
    }

    const token = (await resp.json()) as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
    };

    if (!token.access_token) {
      logger.warn("AniList PIN exchange returned no access_token");
      res.status(400).json({ error: "exchange_failed" });
      return;
    }

    const expiresIn = Number.isFinite(token.expires_in)
      ? Math.floor(token.expires_in)
      : 31536000; // AniList grants ~1 year
    logger.info("AniList PIN exchange success — token returned to SPA");
    res.json({
      access_token: token.access_token,
      expires_in: expiresIn,
      token_type: token.token_type || "Bearer",
    });
  } catch (e) {
    logger.error({ err: e }, "AniList PIN exchange threw");
    res.status(502).json({ error: "network_error" });
  }
});

// ── 2. Callback — exchange the code for an access token ────────────────────
router.get("/auth/anilist/callback", async (req: Request, res: Response) => {
  const origin = originFrom(req);
  const frontendCb = `${origin}/auth/anilist/callback`;

  const code = typeof req.query.code === "string" ? req.query.code : "";
  const oauthError =
    typeof req.query.error === "string" ? req.query.error : "";

  // AniList reports user-side failures (e.g. user tapped Cancel) via ?error=
  if (oauthError || !code) {
    logger.info({ oauthError }, "AniList OAuth denied/empty code");
    res.redirect(
      302,
      `${frontendCb}#error=${encodeURIComponent(fragSafe(oauthError || "no_code"))}`,
    );
    return;
  }

  const clientId = process.env.ANILIST_CLIENT_ID;
  const clientSecret = process.env.ANILIST_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    logger.error("AniList OAuth callback without client id/secret configured");
    res.redirect(
      302,
      `${frontendCb}#error=${encodeURIComponent("not_configured")}`,
    );
    return;
  }

  // The token exchange REQUIRES the exact same redirect_uri as the authorize
  // request — both derive from the request origin, so they match by design.
  const redirectUri = `${origin}/api/auth/anilist/callback`;

  try {
    const resp = await fetch(ANILIST_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code,
      }),
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      logger.warn(
        { status: resp.status, body: body.slice(0, 300) },
        "AniList token exchange failed",
      );
      res.redirect(
        302,
        `${frontendCb}#error=${encodeURIComponent("exchange_failed")}`,
      );
      return;
    }

    const token = (await resp.json()) as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
    };

    if (!token.access_token) {
      logger.warn("AniList token exchange returned no access_token");
      res.redirect(
        302,
        `${frontendCb}#error=${encodeURIComponent("exchange_failed")}`,
      );
      return;
    }

    const expiresIn = Number.isFinite(token.expires_in)
      ? Math.floor(token.expires_in)
      : 31536000; // AniList grants ~1 year
    logger.info("AniList OAuth success — token relayed to SPA fragment");
    res.redirect(
      302,
      `${frontendCb}#access_token=${encodeURIComponent(token.access_token)}` +
        `&expires_in=${expiresIn}` +
        `&token_type=${fragSafe(token.token_type || "Bearer")}`,
    );
  } catch (e) {
    logger.error({ err: e }, "AniList token exchange threw");
    res.redirect(
      302,
      `${frontendCb}#error=${encodeURIComponent("network_error")}`,
    );
  }
});

export default router;
