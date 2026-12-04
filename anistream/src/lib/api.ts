/**
 * API base URL resolver.
 *
 * All API/embed URLs in this app are relative ("/api/..."). By default they
 * resolve against the same origin the frontend is served from — which is what
 * you want when frontend and backend are deployed together (e.g. Replit, or a
 * single Docker container serving both static files and /api).
 *
 * If you host the API elsewhere (e.g. on Koyeb, Railway, or any other domain
 * like `https://myapi.koyeb.app` or `https://stream-foo.anix.at`), set:
 *
 *   VITE_API_BASE_URL=https://myapi.koyeb.app
 *
 * in your `.env` file (or your hosting provider's env vars). Every `/api/...`
 * call will then be prefixed with that origin automatically — no code changes
 * needed. The env var is read at BUILD time (Vite inlines `VITE_*` vars), so
 * rebuild after changing it.
 *
 * Trailing slash is stripped to avoid `//api/...` in the final URL.
 *
 * Example:
 *   apiUrl("/api/anime/123/details")
 *     → "/api/anime/123/details"                       (same-origin, default)
 *     → "https://myapi.koyeb.app/api/anime/123/details" (with VITE_API_BASE_URL)
 */

const RAW_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined ?? "").trim();

// Strip trailing slash(es) so we never produce `//api/...`.
export const API_BASE_URL = RAW_BASE.replace(/\/+$/, "");

/**
 * Resolve a relative `/api/...` path against the configured API base URL.
 *
 * Pass-through for absolute URLs (http://, https://, //) and non-/api paths —
 * those are returned unchanged so this is safe to wrap around any URL.
 */
export function apiUrl(path: string): string {
  if (!path) return path;
  // Absolute URL → return as-is
  if (/^(https?:)?\/\//.test(path)) return path;
  // If a base URL is configured AND the path starts with /api/, prepend the base
  if (API_BASE_URL && path.startsWith("/api/")) {
    return `${API_BASE_URL}${path}`;
  }
  return path;
}

/**
 * Same-origin routes served by the Express backend but living OUTSIDE /api —
 * the stream relay pages (/koto.to, /abyss) the watch page
 * embeds as its player iframe, plus /api/embed-proxy. When the frontend and
 * backend share an origin (production single container, or `vite dev` /
 * `vite preview` with the backend-route proxy) these resolve as-is. When the
 * API is hosted on a separate origin (VITE_API_BASE_URL set), they must point
 * at THAT origin — the relay routes are part of the backend app, not the
 * static frontend host. Without this, a split deployment renders the
 * frontend's SPA 404 inside the video player iframe.
 */
const BACKEND_ROUTE_PREFIXES = ["/koto.to", "/abyss", "/api/embed-proxy"];

export function serverUrl(path: string): string {
  if (!path) return path;
  if (/^(https?:)?\/\//.test(path)) return path;
  if (API_BASE_URL && (path.startsWith("/api/") || BACKEND_ROUTE_PREFIXES.some((p) => path.startsWith(p)))) {
    return `${API_BASE_URL}${path}`;
  }
  return path;
}
