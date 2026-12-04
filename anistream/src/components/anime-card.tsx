import { Link } from "wouter";
import { Play, Check } from "lucide-react";
import { cn, cardPoster } from "../lib/utils";
import { loadSettings } from "../lib/settings";

/* ────────────────────────────────────────────────────────────────────────────
   AnimeCard — EXACT just4anime.online card structure (their DOM/classes),
   rendered in our red theme.

   Layout (from their compiled site):
   ┌──────────────┐
   │              │  poster — aspect 133:184 (padding-bottom calc(100%*184/133))
   │    poster    │  w-[115px] mobile / w-[165px] md+ (set by parent row)
   │              │  hover: img scale-105 + primary play circle fade-in
   └──────────────┘
   ● Full Anime Title Here          ← colored dot (AniList cover color) + FULL
     TV • 2013 • ★8.5                 name (line-clamp-1, title attr) + meta
                                      line: FORMAT • YEAR • score (anime color)

   Per-anime accent color (AniList `coverImage.color`) tints the dot, the
   score, and the title on hover — exactly like j4a. Falls back to our
   primary red when AniList has no color for the entry.
   ──────────────────────────────────────────────────────────────────────────── */

export interface AnimeCardData {
  id: number;
  title: string;
  posterUrl: string;
  type?: string | null;
  year?: number | null;
  color?: string | null;
  score?: number | null;
  episodes?: number | null;
  status?: string | null;
}

function formatShort(t?: string | null) {
  if (!t) return null;
  const u = t.toUpperCase();
  if (u === "TV" || u === "TV_SHORT" || u === "ANIME") return "TV";
  if (u === "MOVIE") return "Movie";
  if (u === "OVA") return "OVA";
  if (u === "ONA") return "ONA";
  if (u === "SPECIAL") return "Special";
  if (u === "MUSIC") return "Music";
  return t;
}

export function AnimeCard({
  item,
  index = 0,
  showEpisodes = false,
}: {
  item: AnimeCardData;
  index?: number;
  showEpisodes?: boolean;
}) {
  const accent = item.color || "hsl(var(--primary))";
  const fmt = formatShort(item.type);
  const eps = item.episodes ?? null;
  // Card Click Action (settings): cards open the details page by default;
  // "Watch Page" mode sends them straight into episode 1 instead. Read
  // synchronously per render — localStorage, no re-render wiring needed.
  const cardHref = loadSettings().cardClickAction === "watch"
    ? `/watch/${item.id}/1`
    : `/anime/${item.id}`;

  return (
    <div
      className="card-in group/card cardRowContainer"
      style={{
        ["--card-color" as string]: accent,
        // Capped stagger: cards rise in with ~35ms steps (max ~350ms so
        // late cards in a long row don't wait). Only plays on MOUNT —
        // initial load, tab switches (RowSlider re-keys), and when a
        // below-fold cv-auto row first renders near the viewport.
        animationDelay: `${Math.min(index, 10) * 35}ms`,
      }}
    >
      {/* Poster + link */}
      <div className="relative mb-3 w-full">
        <Link
          id={`card-${item.id}-${index}`}
          href={cardHref}
          title={item.title}
          aria-label={`${item.title} - ${cardHref.startsWith("/watch") ? "Start watching" : "View details"}`}
          className="cardRowLink relative block touch-manipulation rounded-lg transition-transform duration-150 ease-out select-none [tap-highlight-color:transparent] focus:outline-none focus-visible:ring-2 focus-visible:ring-foreground/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-[0.96]"
        >
          <div
            style={{ paddingBottom: "calc(100% * 184 / 133)" }}
            className="relative rounded-lg overflow-hidden transition-[box-shadow,filter] duration-150 ease-out active:ring-2 active:ring-foreground/30 active:shadow-lg active:brightness-95"
          >
            <div className="absolute inset-0 h-full w-full overflow-hidden">
              <div className="relative h-full w-full">
                <img
                  alt={item.title}
                  loading="lazy"
                  decoding="async"
                  src={cardPoster(item.posterUrl)}
                  /* SMOOTHNESS (1/3): medium-sized posters — 3× less bandwidth
                     + 3× less decode work at the exact same on-screen size.
                     SMOOTHNESS (2/3): fade in on load (.img-fade) — images
                     materialize softly instead of snapping in mid-scroll.
                     SMOOTHNESS (3/3): no permanent will-change — the old
                     will-change-transform pinned ~2 GPU layers PER CARD
                     (100+ site-wide) → memory pressure → fling-scroll hitches
                     on mid Androids. The browser auto-promotes the layer for
                     the 300ms hover transition anyway. */
                  ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
                  onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
                  className="cardRowImage img-fade object-cover transition-transform duration-300 ease-out group-focus-within/card:scale-105 group-hover/card:scale-105 h-full w-full"
                />
              </div>
              {/* Hover play circle */}
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 ease-out group-focus-within/card:opacity-100 group-hover/card:opacity-100">
                <div className="bg-primary/90 flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-transform duration-150 group-hover/card:scale-110 md:h-14 md:w-14">
                  <Play className="text-primary-foreground ml-0.5 h-5 w-5 fill-current md:h-6 md:w-6" />
                </div>
              </div>
            </div>
            {/* Active gradient overlay */}
            <div className="cardRowOverlay from-primary/0 via-primary/0 to-primary/0 active:from-primary/10 active:via-primary/5 active:to-primary/0 pointer-events-none absolute inset-0 z-20 bg-gradient-to-b transition-all duration-75" aria-hidden />
            {/* Active checkmark */}
            <div
              className="absolute top-2 left-2 z-30 pointer-events-none w-6 h-6 rounded-full bg-primary/0 border-2 border-transparent flex items-center justify-center transition-[transform,opacity,background-color,border-color] duration-100 scale-0 opacity-0 active:scale-100 active:opacity-100 active:bg-primary active:border-primary"
              aria-hidden
            >
              <Check className="text-primary-foreground h-3.5 w-3.5" strokeWidth={3} />
            </div>
          </div>
        </Link>

        {/* Episode-count badge (top-right, j4a "N eps" chip) — theme-aware
            poster chip (white pill in light mode); no permanent will-change:
            ~20 of these render on the homepage at once; the layer diet
            matters more than pre-promoting a static chip */}
        {showEpisodes && eps != null && eps > 0 && (
          <div className="pointer-events-none absolute top-2 right-2 z-20">
            <div className="poster-chip flex items-center rounded-full px-2.5 py-1 text-xs shadow-lg md:text-sm">
              <Play className="mr-1 size-3 fill-current md:size-4" strokeWidth={2} />
              <span className="font-semibold">{eps}</span>
              <span className="ml-1 opacity-80">eps</span>
            </div>
          </div>
        )}
      </div>

        {/* Dot + title + meta (j4a grid) — dot carries the anime color
            (darkened automatically in light mode via .card-dot) */}
      <div className="mt-3 grid grid-cols-[10px_1fr] items-start gap-1 px-1.5 md:grid-cols-[12px_1fr] md:gap-2">
        <div
          className="card-dot mt-1 h-1.5 w-1.5 rounded-full transition-transform duration-300 ease-out group-hover/card:scale-125 md:h-2 md:w-2"
          aria-hidden
        />
        <div className="min-w-0 flex-1" style={{ ["--hover-color" as string]: accent }}>
          <h3
            title={item.title}
            className="cardRowTitle text-foreground line-clamp-2 text-left text-xs leading-5 font-semibold md:text-sm"
          >
            {item.title}
          </h3>
          <div className="text-muted-foreground mt-1 -ml-4 flex items-center gap-1.5 text-[10px] md:text-xs">
            {fmt && <span className="font-medium tracking-wide uppercase">{fmt}</span>}
            {fmt && item.year != null && <span className="text-muted-foreground/50">•</span>}
            {item.year != null && <span className="font-medium">{item.year}</span>}
            {item.score != null && (
              <>
                <span className="text-muted-foreground/50">•</span>
                <span className="card-score flex items-center gap-0.5 font-medium transition-colors duration-300">
                  <svg className="h-2.5 w-2.5 fill-current md:h-3 md:w-3" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">
                    <path d="M10 15l-5.878 3.09 1.123-6.545L.489 6.91l6.572-.955L10 0l2.939 5.955 6.572.955-4.756 4.635 1.123 6.545z" />
                  </svg>
                  {(item.score / 10).toFixed(1)}
                </span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Card skeleton (j4a shape) ─────────────────────────────────────────────── */
export function AnimeCardSkeleton() {
  return (
    <div className="w-full" aria-hidden>
      <div className="mb-3 w-full">
        <div className="relative w-full overflow-hidden rounded-lg" style={{ paddingBottom: "calc(100% * 184 / 133)" }}>
          <div className="animate-pulse bg-accent/40 absolute inset-0 h-full w-full rounded-lg" />
        </div>
      </div>
      <div className="mt-3 grid grid-cols-[10px_1fr] items-start gap-1 px-1.5 md:grid-cols-[12px_1fr] md:gap-2">
        <div className="animate-pulse bg-accent/40 mt-1 h-1.5 w-1.5 rounded-full md:h-2 md:w-2" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="animate-pulse bg-accent/40 rounded-md h-3.5 w-4/5 md:h-4" />
          <div className="animate-pulse bg-accent/40 rounded-md h-2.5 w-3/5 md:h-3" />
        </div>
      </div>
    </div>
  );
}
