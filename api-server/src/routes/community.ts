import { Router, type IRouter, type Request, type Response } from "express";

/**
 * Community comments proxy — bridges our frontend to the shared anime
 * community comment system at auth.animex.one.
 *
 * Why proxy instead of calling auth.animex.one directly from the browser:
 *   1. Their session cookies would be THIRD-PARTY cookies from our origin —
 *      Safari/Firefox (and soon Chrome) block those, silently breaking
 *      login. Proxying makes the session first-party to US.
 *   2. Keeps the upstream origin out of our client bundle entirely.
 *
 * Session mapping: our own opaque cookie (`anistream_cm`) holds an
 * AES-encrypted blob of the upstream cookies + bearer token. On each
 * request we decrypt → forward → capture fresh Set-Cookie/JSON tokens →
 * re-encrypt → set our cookie again. Fully stateless for our server.
 *
 * Upstream API (decoded from the community system's own client bundle):
 *   GET  /api/comments?artifact_id=&artifact_target=&page=&limit=
 *   POST /api/comments/add        {artifact_id, artifact_target, artifact_title, content, parentId?, isSpoil}
 *   POST /api/comments/like       {commentId}
 *   POST /api/comments/dislike    {commentId}
 *   GET  /api/comments/replies?commentId=&page=&limit=
 *   PUT  /api/comments/edit       {commentId, content}
 *   DELETE /api/comments/delete   {commentId}
 *   POST /api/auth/login          {identifier, password}
 *   POST /api/auth/register       {username, nickname, email, password, ...}  (upstream-gated)
 *   POST /api/auth/logout
 *   POST /api/auth/refresh        {refreshToken}
 *   GET  /api/user                → {user}
 */

const UPSTREAM = "https://auth.animex.one";
const OUR_COOKIE = "anistream_cm";

// ── Lightweight AES session crypto (no deps: node:crypto) ───────────────────
import crypto from "node:crypto";

function sessionKey(): Buffer {
  // Dev default — override with COMMUNITY_SESSION_KEY in production.
  const secret = process.env.COMMUNITY_SESSION_KEY ?? "anistream-community-session-v1";
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptBlob(obj: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sessionKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, data]).toString("base64url");
}

function decryptBlob(raw: string | undefined): Record<string, string> | null {
  if (!raw) return null;
  try {
    const buf = Buffer.from(raw, "base64url");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", sessionKey(), iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(out);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

/** Extract the cookie pairs we care about from a Set-Cookie header value. */
function cookiePair(sc: string): { name: string; value: string } | null {
  const m = /^([^=]+)=([^;]*)/.exec(sc);
  if (!m) return null;
  const name = m[1].trim();
  if (/^(path|domain|expires|max-age|samesite|secure|httponly)$/i.test(name)) return null;
  return { name, value: m[2] };
}

interface ForwardResult {
  status: number;
  body: string;
  cookies: Record<string, string>;
  tokens?: { token?: string; refreshToken?: string };
}

/**
 * Forward a community request upstream with our stored session attached.
 * Returns the response plus any NEW cookies/tokens learned from it.
 */
async function forward(
  path: string,
  method: string,
  session: Record<string, string> | null,
  body?: unknown,
): Promise<ForwardResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    // NOTE: no Origin/Referer — the upstream treats browser-shaped origins it
    // can't match against its own CORS list as Forbidden; a bare server-side
    // fetch (like a plain curl) is accepted.
  };
  if (session) {
    const cookieHeader = Object.entries(session)
      .filter(([, v]) => v && !v.startsWith("__token"))
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (session.__token) headers.Authorization = `Bearer ${session.__token}`;
  }

  const res = await fetch(`${UPSTREAM}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // Learn cookies from set-cookie (may be several)
  const cookies: Record<string, string> = {};
  const rawSetCookies = res.headers.getSetCookie?.() ?? [];
  for (const sc of rawSetCookies) {
    const pair = cookiePair(sc);
    if (pair) cookies[pair.name] = pair.value;
  }

  const text = await res.text();
  let tokens: { token?: string; refreshToken?: string } | undefined;
  try {
    const json = JSON.parse(text);
    if (json && typeof json === "object") {
      if (typeof json.token === "string" || typeof json.refreshToken === "string") {
        tokens = { token: json.token, refreshToken: json.refreshToken };
      }
    }
  } catch {
    /* not JSON — fine */
  }

  return { status: res.status, body: text, cookies, tokens };
}

const communityRouter: IRouter = Router();

/** Read our session cookie → upstream session map. */
function readSession(req: Request): Record<string, string> | null {
  const raw = (req as Request & { cookies?: Record<string, string> }).cookies?.[OUR_COOKIE];
  return decryptBlob(typeof raw === "string" ? raw : undefined);
}

/** Persist the (merged) session back as OUR cookie. */
function writeSession(res: Response, session: Record<string, string>) {
  const blob = encryptBlob(session);
  res.cookie(OUR_COOKIE, blob, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    path: "/",
  });
}

/**
 * Generic bridge: attach session → forward → merge learned cookies/tokens →
 * relay status + body to the client.
 */
async function bridge(req: Request, res: Response, upstreamPath: string, method?: string) {
  const m = (method ?? req.method).toUpperCase();
  let session = readSession(req) ?? {};

  let result: ForwardResult;
  try {
    result = await forward(upstreamPath, m, Object.keys(session).length ? session : null, req.body);
  } catch {
    res.status(502).json({ error: "Community service unreachable" });
    return;
  }

  // Merge learned cookies into the session (simple KV — no expiry tracking;
  // upstream re-sets what matters on each auth'd call).
  let changed = false;
  for (const [k, v] of Object.entries(result.cookies)) {
    if (session[k] !== v) { session[k] = v; changed = true; }
  }
  if (result.tokens?.token) { session.__token = result.tokens.token; changed = true; }
  if (result.tokens?.refreshToken) { session.__refreshToken = result.tokens.refreshToken; changed = true; }
  if (changed && Object.keys(session).filter(k => !k.startsWith("__")).length >= 0) {
    // Persist session only when we actually learned something (login flows);
    // plain reads stay cookie-less unless upstream sets something.
    if (Object.keys(result.cookies).length > 0 || result.tokens || session.__token) {
      writeSession(res, session);
    }
  }

  res.status(result.status)
    .set("Content-Type", result.body.trimStart().startsWith("{") || result.body.trimStart().startsWith("[")
      ? "application/json; charset=utf-8"
      : "text/plain; charset=utf-8")
    .set("Cache-Control", "no-store")
    .send(result.body);
}

// ── Routes (all under /api/community) ────────────────────────────────────────

// Comments list (public)
communityRouter.get("/comments", (req, res) => {
  const qs = new URLSearchParams();
  for (const k of ["artifact_id", "artifact_target", "page", "limit"]) {
    const v = req.query[k];
    if (v !== undefined) qs.set(k, String(v));
  }
  return bridge(req, res, `/api/comments?${qs.toString()}`, "GET");
});

// Comment replies
communityRouter.get("/comments/replies", (req, res) => {
  const qs = new URLSearchParams();
  for (const k of ["commentId", "page", "limit"]) {
    const v = req.query[k];
    if (v !== undefined) qs.set(k, String(v));
  }
  return bridge(req, res, `/api/comments/replies?${qs.toString()}`, "GET");
});

// Add a comment (auth)
communityRouter.post("/comments/add", (req, res) =>
  bridge(req, res, "/api/comments/add", "POST"));

// Like / dislike (auth)
communityRouter.post("/comments/like", (req, res) =>
  bridge(req, res, "/api/comments/like", "POST"));
communityRouter.post("/comments/dislike", (req, res) =>
  bridge(req, res, "/api/comments/dislike", "POST"));

// Edit / delete (auth)
communityRouter.put("/comments/edit", (req, res) =>
  bridge(req, res, "/api/comments/edit", "PUT"));
communityRouter.delete("/comments/delete", (req, res) =>
  bridge(req, res, "/api/comments/delete", "DELETE"));

// Auth
communityRouter.post("/auth/login", (req, res) =>
  bridge(req, res, "/api/auth/login", "POST"));
communityRouter.post("/auth/register", (req, res) =>
  bridge(req, res, "/api/auth/register", "POST"));
communityRouter.post("/auth/logout", (req, res) => {
  res.clearCookie(OUR_COOKIE, { path: "/" });
  return bridge(req, res, "/api/auth/logout", "POST");
});
communityRouter.post("/auth/refresh", (req, res) =>
  bridge(req, res, "/api/auth/refresh", "POST"));

// Password reset (public)
communityRouter.post("/auth/reset-password", (req, res) =>
  bridge(req, res, "/api/user/reset-password", "POST"));

// Current user (auth)
communityRouter.get("/user", (req, res) =>
  bridge(req, res, "/api/user", "GET"));

export default communityRouter;
