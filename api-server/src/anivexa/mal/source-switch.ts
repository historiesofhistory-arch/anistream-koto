// ─────────────────────────────────────────────────────────────────────────────
// DATA_SOURCE switch — controls which source catalog routes use
// ─────────────────────────────────────────────────────────────────────────────
//
// KOTO VERSION default:
//   - DATA_SOURCE env var: "koto" (default) | "anilist" | "mal"
//   - "koto" → catalog data scraped from KotoPlay (kotoplay.to /data/*)
//   - "mal"  + MAL_CLIENT_ID set → MAL catalog (legacy option)
//   - "anilist" → the original AniList catalog
//   - KotoPlay/MAL failures fall back to AniList inside each route, so the
//     site still renders when the active source is down.
//
// Stream/episode/skip-times routes always use AniList IDs as the app-wide
// id space — KotoPlay's own records carry ani_id/mal_id, so the mapping is
// exact (see anivexa/koto/koto-client.js).

import { isMalEnabled } from "./client.js";

const DATA_SOURCE = (process.env.DATA_SOURCE || "koto").toLowerCase().trim();

/**
 * Returns true if catalog routes should use MAL instead of AniList.
 * Checks both DATA_SOURCE=mal AND MAL_CLIENT_ID being set.
 */
export function useMalForCatalog(): boolean {
  return DATA_SOURCE === "mal" && isMalEnabled();
}

/**
 * Returns true if catalog routes should scrape KotoPlay (kotoplay.to).
 * This is the KOTO VERSION's default data source.
 */
export function useKotoForCatalog(): boolean {
  return DATA_SOURCE === "koto";
}

/** Source label for response introspection (used in some routes' `source` field). */
export function currentCatalogSource(): "koto" | "anilist" | "mal" {
  if (useKotoForCatalog()) return "koto";
  return useMalForCatalog() ? "mal" : "anilist";
}
