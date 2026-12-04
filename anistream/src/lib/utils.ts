import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Card-grid poster URL — AniList CDN size downgrade for SMALL contexts.
 *
 * Card thumbnails render at 115–165 CSS px wide, but the API serves the
 * extraLarge cover (~460px, 80–300 KB). Swapping the path segment
 * `/cover/large/` → `/cover/medium/` fetches the ~230px variant (~25–40 KB,
 * 3× lighter) — identical sharpness at card size, 3× less bandwidth and
 * 3× less main-thread image decode while scrolling. Cloudflare-cached on
 * AniList's CDN (verified: same hash, both variants 200).
 *
 * Used by card grids/rows ONLY (home rows, browse, search, history,
 * favorites, schedule). Hero banners and details pages keep the large
 * variant — they actually display at full width.
 *
 * Non-AniList URLs pass through untouched.
 */
export function cardPoster(url: string): string {
  if (!url) return url;
  return url.includes("anilistcdn") && url.includes("/cover/large/")
    ? url.replace("/cover/large/", "/cover/medium/")
    : url;
}
